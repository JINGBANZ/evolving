import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import { initCommand } from "../../../src/cli/init.js";
import {
  makeProcessSignalHandler,
  runCommand,
  type SandboxFactoryArgs,
  type SignalHandlers,
} from "../../../src/cli/run.js";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";
import { createSandboxManager, type SandboxManager } from "../../../src/sandbox/manager.js";
import { buildSandboxProfile } from "../../../src/sandbox/profile.js";
import { assertInsideTmpdir, sanitizedGitEnv } from "../../helpers/temp-git-repo.js";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

interface InitedRepo {
  cwd: string;
  /** runId of the single run created by init. */
  runId: string;
  /** Worktree root for that run. */
  worktreeRoot: string;
  /** Per-run state paths. */
  paths: ReturnType<typeof resolveRunPaths>;
}

/**
 * Captures the runId by stubbing crypto.randomBytes via init's seam. We pass
 * a fixed id so the test can resolve the on-disk paths deterministically.
 */
async function withInitedRepo(
  fn: (repo: InitedRepo) => Promise<void>,
  opts: { runId?: string; testCommand?: string } = {},
): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-cli-run-"));
  assertInsideTmpdir(cwd);
  const runId = opts.runId ?? "abc12345";
  try {
    runSync(cwd, "git", ["init", "--template=", "-q", "-b", "main"]);
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

    await initCommand(
      {
        cwd,
        randomRunId: () => runId,
        prompts: {
          goal: () => Promise.resolve("test goal"),
          backend: () => Promise.resolve("claude-code"),
          text: () => Promise.resolve(""),
          select: () => Promise.resolve(""),
        },
        // Skip real sandbox spawn for setup-detect's setup command.
        runSetup: async () => ({ exitCode: 0, stderr: "" }),
        // Stub the init agent so init doesn't spawn a real backend; the test
        // overwrites testing.command below anyway.
        runInitAgent: async (args) => ({ goal: args.rawGoal, testCommand: "sh test.sh" }),
      },
      { print: () => {} },
    );

    const paths = resolveRunPaths(cwd, runId);
    const worktreeRoot = paths.worktreeDir;

    // The cycle now runs INSIDE the worktree. Write test.sh + the config-of-
    // record there. .evolving/config.json itself lives at the user repo root
    // (run.ts reads it from opts.cwd) — only the testing.command targets the
    // worktree's filesystem.
    const testScript = "test.sh";
    writeFileSync(
      join(worktreeRoot, testScript),
      `#!/bin/sh
echo "5 pass"
echo "All files | 95 |"
exit 0
`,
    );
    runSync(worktreeRoot, "chmod", ["+x", testScript]);
    runSync(worktreeRoot, "git", ["add", testScript]);
    runSync(worktreeRoot, "git", ["commit", "-q", "-m", "test fixture"]);

    // Update the config at the user repo root with the test command. This
    // commit lands on `evolving/main` (the user's checkout post-init).
    const cfgPath = join(cwd, ".evolving/config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.testing.command = opts.testCommand ?? "sh test.sh";
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    runSync(cwd, "git", ["add", ".evolving/config.json"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "test command"]);

    await fn({ cwd, runId, worktreeRoot, paths });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const idleScout = { kind: "idle", learnings: "nothing surfaced this cycle." };

function fakeIdleRuntime(): AgentRuntime {
  return {
    async run(_opts: AgentRunOptions): Promise<AgentResult> {
      return {
        output: JSON.stringify(idleScout),
        tokensUsed: 100,
        durationMs: 50,
        status: "ok",
      };
    },
  };
}

const noopSignals = () => () => {};

/**
 * Test seam — synthesize a sandbox factory the run command will call. We
 * route through `createSandboxManager` with the real profile so the cycle
 * still works end-to-end on the test platform; the seam exists so other
 * tests can spy on the args run.ts passes.
 */
function captureSandbox(
  capture: { args?: SandboxFactoryArgs },
  options: { network?: "allow" | "deny" } = {},
) {
  return (args: SandboxFactoryArgs): SandboxManager => {
    capture.args = args;
    const profile = buildSandboxProfile({
      userRepoRoot: args.userRepoRoot,
      worktreeRoot: args.worktreeRoot,
      runId: args.runId,
      sandboxHome: args.sandboxHome,
      sandboxTmp: args.sandboxTmp,
      network: options.network ?? args.network,
      envPassthrough: [...args.envPassthrough],
      homePath: tmpdir(),
    });
    return createSandboxManager({ profile });
  };
}

// These suites exercise `runCommand` end-to-end against real git +
// real ASRT. When the test process is itself confined by an outer
// sandbox (e.g. evolving's own baseline command pointed at this
// repo), the inner `sandbox-exec` invocation can't nest — every
// spawn through the captured sandbox manager fails before producing
// useful output. ASRT sets `SANDBOX_RUNTIME=1` on every confined
// process (see `@anthropic-ai/sandbox-runtime`'s `generateProxyEnvVars`),
// so we use that as the canonical "am I inside another sandbox?"
// signal and skip the whole file there. Host runs (no outer sandbox)
// continue to execute every test.
const SKIP_UNDER_OUTER_SANDBOX = process.env.SANDBOX_RUNTIME === "1";

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — preflight (run-path layout)", () => {
  test("aborts with branch-error when worktree is not on evolving/<runId>", async () => {
    await withInitedRepo(async ({ cwd, worktreeRoot, runId }) => {
      // Detach the worktree HEAD so we're no longer on evolving/<runId>.
      runSync(worktreeRoot, "git", ["checkout", "-q", "--detach"]);
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("branch-error");
      if (r.kind === "branch-error") {
        expect(r.reason).toContain(`evolving/${runId}`);
      }
    });
  });

  test("aborts with dirty-tree when worktree has uncommitted changes", async () => {
    await withInitedRepo(async ({ cwd, worktreeRoot }) => {
      writeFileSync(join(worktreeRoot, "scratch.txt"), "uncommitted");
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("dirty-tree");
    });
  });

  test("aborts with preflight-test-failed when the testing.command exits non-zero", async () => {
    // Use a test command that always fails. The preflight should catch
    // this BEFORE the cycle loop runs — saving the user the cost of
    // N silent crash cycles before `maxCyclesWithoutProgress` trips.
    await withInitedRepo(
      async ({ cwd, paths }) => {
        const { io, lines } = captureIO();
        const r = await runCommand(
          { cwd, once: true },
          {
            print: io.print,
            runtimeFactory: fakeIdleRuntime,
            installSignalHandlers: noopSignals,
          },
        );
        expect(r.kind).toBe("preflight-test-failed");
        if (r.kind === "preflight-test-failed") {
          // The reason includes the command name and the pass/fail tally
          // so the user can immediately see what was checked.
          expect(r.reason).toContain("baseline preflight");
          expect(r.reason).toContain("sh -c 'echo broken; exit 1'");
          expect(r.failed >= 0).toBe(true);
        }
        // The CLI prints the reason + summary so a tail of stdout is
        // enough to diagnose; the user shouldn't need to open log.jsonl.
        const out = lines.join("\n");
        expect(out).toContain("baseline preflight");
        expect(out).toContain("run `sh -c 'echo broken; exit 1'` locally to debug.");
        // The early-return path must still release the lock; otherwise
        // a follow-up `evolving run` would refuse to start.
        expect(existsSync(paths.lockFile)).toBe(false);
        // Preflight aborted before the loop, so no cycle entry was
        // written to the run-dir log.
        expect(existsSync(paths.logFile)).toBe(false);
      },
      { testCommand: "sh -c 'echo broken; exit 1'" },
    );
  });

  test("aborts with config-error when .evolving/config.json is missing", async () => {
    await withInitedRepo(async ({ cwd }) => {
      rmSync(join(cwd, ".evolving/config.json"));
      runSync(cwd, "git", ["add", "-A"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "remove config"]);
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("config-error");
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — single-cycle (--once)", () => {
  test("runs one idle cycle and writes it to the run-dir log", async () => {
    await withInitedRepo(async ({ cwd, paths }) => {
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cyclesRan).toBe(1);

      expect(existsSync(paths.logFile)).toBe(true);
      const logged = readFileSync(paths.logFile, "utf8").trim().split("\n");
      expect(logged).toHaveLength(1);
      const entry = JSON.parse(logged[0] ?? "{}");
      expect(entry.status).toBe("idle");
      expect(entry.cycle).toBe(1);
      expect(lines.some((l) => l.includes("cycle 1"))).toBe(true);
    });
  });

  test("releases the run-dir lock on exit", async () => {
    await withInitedRepo(async ({ cwd, paths }) => {
      const { io } = captureIO();
      await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(existsSync(paths.lockFile)).toBe(false);
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — selector resolution", () => {
  test("--run <runId> selects that run by id", async () => {
    await withInitedRepo(async ({ cwd, runId, paths }) => {
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, run: runId, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      // The log was written under the selected run-dir.
      expect(existsSync(paths.logFile)).toBe(true);
    });
  });

  test("--label <name> selects the run with that label", async () => {
    await withInitedRepo(async ({ cwd, paths }) => {
      // Label the existing run.
      writeFileSync(paths.labelFile, "perf\n");
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, label: "perf", once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      expect(existsSync(paths.logFile)).toBe(true);
    });
  });

  test("returns run-not-found for an unknown runId", async () => {
    await withInitedRepo(async ({ cwd }) => {
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, run: "deadbeef", once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") {
        expect(r.reason).toContain("deadbeef");
      }
    });
  });

  test("returns run-ambiguous when multiple runs exist and no selector is passed", async () => {
    await withInitedRepo(async ({ cwd, runId }) => {
      // Manually create a second run-dir alongside the first. We don't need
      // a real worktree here — resolveRun reads from `.evolving/runs/`.
      const secondRunId = "ffff0000";
      mkdirSync(join(cwd, ".evolving/runs", secondRunId), { recursive: true });
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        expect(r.runs).toHaveLength(2);
        const ids = r.runs.map((x) => x.runId).sort();
        expect(ids).toEqual([runId, secondRunId].sort());
      }
      // The user sees both run options in the print stream.
      expect(lines.some((l) => l.includes(runId))).toBe(true);
      expect(lines.some((l) => l.includes(secondRunId))).toBe(true);
    });
  });

  test("auto-resolves when exactly one run exists and no selector is passed", async () => {
    await withInitedRepo(async ({ cwd, paths }) => {
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      // Auto-resolve picked the only run-dir.
      expect(existsSync(paths.logFile)).toBe(true);
    });
  });

  test("threads sandbox factory args (worktreeRoot + runId + sandbox dirs) and writes to run-dir log", async () => {
    await withInitedRepo(async ({ cwd, runId, worktreeRoot, paths }) => {
      const captured: { args?: SandboxFactoryArgs } = {};
      const factory = captureSandbox(captured);
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
          sandboxFactory: factory,
        },
      );

      expect(r.kind).toBe("ok");
      expect(captured.args).toBeDefined();
      if (captured.args) {
        expect(captured.args.userRepoRoot).toBe(cwd);
        expect(captured.args.worktreeRoot).toBe(worktreeRoot);
        expect(captured.args.runId).toBe(runId);
        // The sandbox-private $HOME/$TMPDIR live under the per-run state dir
        // (`.evolving/runs/<runId>/`), NOT inside the worktree. This is what
        // keeps the worktree's `git status` clean across cycles.
        expect(captured.args.sandboxHome).toBe(paths.sandboxHomeDir);
        expect(captured.args.sandboxTmp).toBe(paths.sandboxTmpDir);
        expect(captured.args.sandboxHome.startsWith(worktreeRoot)).toBe(false);
        expect(captured.args.sandboxTmp.startsWith(worktreeRoot)).toBe(false);
      }
      // The cycle wrote its log to the run-dir, confirming run.ts threaded
      // the run-keyed logFile (logPath = paths.logFile).
      expect(existsSync(paths.logFile)).toBe(true);
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — loop safety caps", () => {
  test("exits with stopped after maxCyclesWithoutProgress consecutive non-keep cycles", async () => {
    await withInitedRepo(async ({ cwd }) => {
      // Tighten the cap to 2 so we don't burn time.
      const cfgPath = join(cwd, ".evolving/config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxCyclesWithoutProgress = 2;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", ".evolving/config.json"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "tighten cap"]);

      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );

      expect(r.kind).toBe("stopped");
      if (r.kind === "stopped") {
        expect(r.cyclesRan).toBe(2);
        expect(r.reason).toContain("without a keep");
      }
      expect(lines.some((l) => l.includes("cycle 1"))).toBe(true);
      expect(lines.some((l) => l.includes("cycle 2"))).toBe(true);
    });
  });

  test("exits with stopped when lifetime tokens hit safety.maxTotalTokens", async () => {
    await withInitedRepo(async ({ cwd }) => {
      const cfgPath = join(cwd, ".evolving/config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxTotalTokens = 50; // very small
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", ".evolving/config.json"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "tighten lifetime cap"]);

      const { io } = captureIO();
      const r = await runCommand(
        { cwd },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime, // 100 tokens per idle cycle > 50 cap
          installSignalHandlers: noopSignals,
        },
      );

      expect(r.kind).toBe("stopped");
      if (r.kind === "stopped") {
        expect(r.cyclesRan).toBe(1);
        expect(r.reason).toContain("token cap");
      }
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — lockfile contention", () => {
  test("aborts with lock-held when another live PID owns the run-dir lock", async () => {
    await withInitedRepo(async ({ cwd, runId, paths }) => {
      writeFileSync(
        paths.lockFile,
        `${JSON.stringify({ pid: process.pid, startedAt: "x", runId })}\n`,
      );
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("lock-held");
    });
  });

  test("recovers a stale lock (dead PID) with a warning and proceeds", async () => {
    await withInitedRepo(async ({ cwd, runId, paths }) => {
      // PID 99999999 is very-likely-dead on any reasonable system.
      writeFileSync(
        paths.lockFile,
        `${JSON.stringify({ pid: 99_999_999, startedAt: "x", runId })}\n`,
      );
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      expect(lines.some((l) => l.includes("stale lockfile"))).toBe(true);
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)(
  "runCommand — coverage gaps from production paths",
  () => {
    test("surfaces a malformed-line count from loadHistory between iterations", async () => {
      await withInitedRepo(async ({ cwd, paths }) => {
        // Pre-seed the log with one bad line. loadHistory counts it as
        // malformedSkipped; runCommand prints the count once per iteration.
        writeFileSync(paths.logFile, "{ this is not valid json\n");
        const { io, lines } = captureIO();
        const r = await runCommand(
          { cwd, once: true },
          {
            print: io.print,
            runtimeFactory: fakeIdleRuntime,
            installSignalHandlers: noopSignals,
          },
        );
        expect(r.kind).toBe("ok");
        expect(lines.some((l) => l.includes("skipped 1 malformed"))).toBe(true);
      });
    });

    test("multi-cycle: a keep after a non-keep resets the consecutive-non-keep counter", async () => {
      await withInitedRepo(async ({ cwd, worktreeRoot }) => {
        // Cycle 1: idle. Cycle 2: keep (resets counter to 0 — covers line 186).
        // Cycle 3: idle, idle, idle (3 in a row trips maxCyclesWithoutProgress=3).
        const cfgPath = join(cwd, ".evolving/config.json");
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
        cfg.safety.maxCyclesWithoutProgress = 3;
        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
        runSync(cwd, "git", ["add", ".evolving/config.json"]);
        runSync(cwd, "git", ["commit", "-q", "-m", "tighten cap"]);

        let call = 0;
        const runtime: AgentRuntime = {
          async run(opts: AgentRunOptions): Promise<AgentResult> {
            call++;
            // Cycle 2 is the only keep cycle. We detect "keep cycle in progress"
            // by checking which agent role this call is for. Post-ADR 019 the
            // orchestrator threads `role` directly; the adapter no longer
            // receives a tool palette to disambiguate from.
            const isWorkerCall = opts.role === "worker";
            const isGatekeeperCall = opts.role === "gatekeeper";
            if (isWorkerCall) {
              // The Worker phase only fires on cycle 2. Make a real commit in
              // the worktree so DiffStats are valid.
              writeFileSync(join(worktreeRoot, "feat.ts"), "x;\n");
              runSync(worktreeRoot, "git", ["add", "feat.ts"]);
              runSync(worktreeRoot, "git", ["commit", "-q", "-m", "feat"]);
              return {
                output: JSON.stringify({ commitHash: "ignored", notes: "added x" }),
                tokensUsed: 100,
                durationMs: 50,
                status: "ok",
              };
            }
            if (isGatekeeperCall) {
              return {
                output: JSON.stringify({
                  status: "keep",
                  reason: "criterion met",
                  simplification: false,
                  learnings: "lesson",
                }),
                tokensUsed: 100,
                durationMs: 50,
                status: "ok",
              };
            }
            // Scout. Cycle 1 idles; cycle 2 produces a task; cycles 3+ idle.
            if (call === 1 || call >= 3) {
              return {
                output: JSON.stringify({ kind: "idle", learnings: "nothing" }),
                tokensUsed: 50,
                durationMs: 25,
                status: "ok",
              };
            }
            return {
              output: JSON.stringify({
                kind: "task",
                what: "Add x",
                why: "needed",
                where: ["feat.ts"],
                successCriteria: "x is exported.",
                scopeJustification: "trivial",
              }),
              tokensUsed: 50,
              durationMs: 25,
              status: "ok",
            };
          },
        };

        const { io } = captureIO();
        const r = await runCommand(
          { cwd },
          { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: noopSignals },
        );

        // The keep at cycle 2 reset the counter; we then need 3 more idles to
        // trip the cap. Total: 1 idle + 1 keep + 3 idles = 5 cycles.
        expect(r.kind).toBe("stopped");
        if (r.kind === "stopped") expect(r.cyclesRan).toBe(5);
      });
    });

    test("baseline carry-forward: across two idle cycles the test command runs only once (preflight), not per cycle", async () => {
      // CAUTION (cross-platform): to observe a sandboxed command's filesystem
      // side effects from the host, write under a path the sandbox maps 1:1 —
      // the worktree root (an fsWrite.allow entry, bind-mounted at the same
      // absolute path on macOS sandbox-exec AND Linux bwrap). Do NOT use
      // `$TMPDIR`: bwrap remaps it, so the host reads a different path than the
      // command wrote and the probe ENOENTs in CI while passing locally on
      // macOS. (This test failed exactly that way once — keep it worktree-based.)
      //
      // Without carry-forward, the preflight + each cycle's baseline phase
      // would all re-run the identical suite against the identical tree:
      // 1 preflight + 2 baselines = 3 executions for two idle cycles. With
      // carry-forward, the preflight seeds cycle 1's baseline and cycle 1's
      // capture seeds cycle 2's — neither idle cycle (same commit, no
      // reinstall) re-runs the suite, so the command executes exactly once.
      //
      // We count executions by having the test command append a byte to a
      // counter file in the worktree root (the command's cwd is the run's
      // worktree). The worktree is bind-mounted at the same absolute path
      // inside and outside the sandbox on every platform (macOS sandbox-exec
      // and Linux bwrap alike), so the host can read back what the sandboxed
      // command wrote — unlike $TMPDIR, which bwrap remaps. The counter file
      // is gitignored (see setup below) so the per-cycle preflight clean
      // (which honors .gitignore) preserves it across cycles; idle cycles run
      // no Worker, so nothing else touches it.
      await withInitedRepo(
        async ({ cwd, worktreeRoot }) => {
          const { io } = captureIO();
          // Two idle cycles: maxCyclesWithoutProgress defaults high enough,
          // so cap the loop at exactly 2 via the safety knob.
          const cfgPath = join(cwd, ".evolving/config.json");
          const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
          cfg.safety.maxCyclesWithoutProgress = 2;
          writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
          runSync(cwd, "git", ["add", ".evolving/config.json"]);
          runSync(cwd, "git", ["commit", "-q", "-m", "cap loop at 2"]);

          // Gitignore the counter file in the worktree so the preflight clean
          // preserves it across cycles (it would otherwise be wiped as
          // untracked agent residue — ADR 028).
          writeFileSync(join(worktreeRoot, ".gitignore"), "runcount\n");
          runSync(worktreeRoot, "git", ["add", ".gitignore"]);
          runSync(worktreeRoot, "git", ["commit", "-q", "-m", "gitignore runcount"]);

          const r = await runCommand(
            { cwd },
            {
              print: io.print,
              runtimeFactory: fakeIdleRuntime,
              installSignalHandlers: noopSignals,
            },
          );

          // Two idle cycles tripped maxCyclesWithoutProgress=2.
          expect(r.kind).toBe("stopped");
          if (r.kind === "stopped") expect(r.cyclesRan).toBe(2);

          // The command appended exactly one line — proof the suite ran once
          // (preflight) and both idle cycles reused the carried baseline.
          const counterPath = join(worktreeRoot, "runcount");
          const runs = readFileSync(counterPath, "utf8").trim().split("\n").filter(Boolean).length;
          expect(runs).toBe(1);
        },
        // The command runs with cwd = worktree root (writable in the sandbox),
        // so `runcount` lands at <worktreeRoot>/runcount on every platform.
        // Emit the pass/coverage markers the parser expects so the suite is
        // "green".
        {
          testCommand: 'sh -c \'echo x >> runcount; echo "5 pass"; echo "All files | 95 |"\'',
        },
      );
    });

    test("makeProcessSignalHandler runs cleanup, arms the grace-period fallback, then exits 130 — even when cleanup throws", async () => {
      // The closure body of the production signal handler:
      //   1. await handlers.onSignal(signal)
      //   2. arm a grace-period fallback (via .finally) — when the fallback
      //      fires, exit(130). The natural unwind through `runCommand`'s
      //      `finally` block normally exits the process first, but the
      //      fallback is the safety net for a wedged adapter.
      // We can't fire a real SIGINT in a test (it'd kill the runner), so we
      // exercise the closure directly with a fake `exit` + a fake
      // `scheduleFallback` so the test can manually invoke the fallback
      // without sleeping 8 seconds.
      const seen: {
        signal?: NodeJS.Signals;
        cleanupCalled: boolean;
        exitCode?: number;
        fallbackMs?: number;
      } = {
        cleanupCalled: false,
      };
      const armed: { fn?: () => void } = {};
      const handler = makeProcessSignalHandler(
        {
          async onSignal(signal) {
            seen.signal = signal;
            seen.cleanupCalled = true;
            throw new Error("simulated EACCES on releaseLock");
          },
        },
        (code) => {
          seen.exitCode = code;
        },
        (fn, ms) => {
          armed.fn = fn;
          seen.fallbackMs = ms;
        },
      );
      handler("SIGINT");
      // Wait one event-loop tick for the .finally microtask.
      await new Promise((r) => setTimeout(r, 0));

      expect(seen.signal).toBe("SIGINT");
      expect(seen.cleanupCalled).toBe(true);
      // Cleanup threw, but the fallback was still armed.
      expect(armed.fn).toBeDefined();
      expect(seen.fallbackMs).toBeGreaterThan(0);
      // exit isn't called yet — the fallback hasn't fired.
      expect(seen.exitCode).toBeUndefined();
      // Manually invoke the fallback (simulating the timer firing).
      armed.fn?.();
      expect(seen.exitCode).toBe(130);
    });

    test("makeProcessSignalHandler arms the fallback exactly once across multiple hard signals", async () => {
      // Two-stage Ctrl+C: an inner handler whose first call is graceful
      // (`armFallback: false`) and second is hard (`armFallback: true`).
      // The fallback timer must be armed exactly once across both calls —
      // re-arming would stack timers and break the `.unref()` contract
      // that lets the natural exit win the race.
      const armed: Array<() => void> = [];
      let callCount = 0;
      const handler = makeProcessSignalHandler(
        {
          async onSignal(_signal) {
            callCount++;
            // First call is graceful, second+ is hard.
            return { armFallback: callCount > 1 };
          },
        },
        () => {},
        (fn) => {
          armed.push(fn);
        },
      );
      handler("SIGINT");
      await new Promise((r) => setTimeout(r, 0));
      // First SIGINT was graceful — no fallback armed yet.
      expect(armed).toHaveLength(0);
      handler("SIGINT");
      await new Promise((r) => setTimeout(r, 0));
      // Second SIGINT was hard — fallback armed exactly once.
      expect(armed).toHaveLength(1);
      handler("SIGINT");
      await new Promise((r) => setTimeout(r, 0));
      // Third SIGINT is also "hard" by the inner handler's count, but the
      // `fallbackArmed` guard keeps the timer from being re-scheduled.
      expect(armed).toHaveLength(1);
    });

    test("makeProcessSignalHandler does NOT arm the fallback on the graceful path", async () => {
      // Regression guard: arming on a graceful first SIGINT would force-exit
      // a cycle that's still legitimately running past the 8-second grace
      // window. Verifies the `armFallback` discriminator in `SignalHandlers`.
      const armed: Array<() => void> = [];
      const handler = makeProcessSignalHandler(
        {
          async onSignal(_signal) {
            return { armFallback: false };
          },
        },
        () => {},
        (fn) => {
          armed.push(fn);
        },
      );
      handler("SIGINT");
      await new Promise((r) => setTimeout(r, 0));
      expect(armed).toHaveLength(0);
    });

    test("default signal handlers register on process and unregister cleanly", async () => {
      // Exercise the production path: don't override installSignalHandlers, so
      // defaultInstallSignalHandlers runs. Verify it returns a working remove
      // function (after which `process` has no leftover SIGINT/SIGTERM listeners
      // from this run). We never actually fire the signal — that would kill
      // the test runner.
      await withInitedRepo(async ({ cwd }) => {
        const sigintBefore = process.listenerCount("SIGINT");
        const sigtermBefore = process.listenerCount("SIGTERM");
        const { io } = captureIO();
        const r = await runCommand(
          { cwd, once: true },
          {
            print: io.print,
            runtimeFactory: fakeIdleRuntime,
            // no `installSignalHandlers` — the default registers on process.
          },
        );
        expect(r.kind).toBe("ok");
        // After the run, listener counts are back to their starting values
        // because the `finally` block called the removeSignals function.
        expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
        expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
      });
    });
  },
);

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCommand — signal handling (two-stage)", () => {
  test("first SIGINT is graceful: in-flight cycle completes, lock released, loop exits without reset", async () => {
    await withInitedRepo(async ({ cwd, paths, worktreeRoot }) => {
      let captured: SignalHandlers | null = null;
      const installSignals = (h: SignalHandlers) => {
        captured = h;
        return () => {};
      };

      // Graceful path: the runtime fires one SIGINT, the cycle completes
      // normally, the loop exits at the boundary. To prove the hard-path
      // reset DID NOT run (the regression that would force-exit a cycle
      // still legitimately running) we mutate a tracked file mid-cycle and
      // assert it survives. The hard-path test below uses the same fixture
      // and asserts the opposite — the file IS reverted — so the two
      // bracket the gating.
      const tracked = join(worktreeRoot, "test.sh");
      const mutated = "mutated mid-cycle — must survive a graceful SIGINT";
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          if (captured) void captured.onSignal("SIGINT");
          // Yield a tick so the handler runs before we return.
          await new Promise((r) => setImmediate(r));
          // First SIGINT must not abort the signal — graceful path.
          expect(opts.signal?.aborted ?? false).toBe(false);
          // Mutate AFTER the SIGINT so the hard-path reset would clobber
          // this if it ran; graceful path must leave it alone.
          writeFileSync(tracked, mutated);
          return {
            output: JSON.stringify(idleScout),
            tokensUsed: 100,
            durationMs: 50,
            status: "ok",
          };
        },
      };

      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );

      expect(r.kind).toBe("stopped-by-user");
      if (r.kind === "stopped-by-user") {
        expect(r.reason).toBe("graceful");
      }
      // The mid-cycle mutation survived — proves no hard-path `git reset`
      // ran during the graceful exit.
      expect(readFileSync(tracked, "utf8")).toBe(mutated);
      // The graceful message was printed; no "aborting now" was printed.
      expect(lines.some((l) => l.includes("finishing current cycle"))).toBe(true);
      expect(lines.some((l) => l.includes("aborting now"))).toBe(false);
      // Cycle entry was written.
      expect(existsSync(paths.logFile)).toBe(true);
      const log = readFileSync(paths.logFile, "utf8").trim().split("\n");
      expect(log.length).toBeGreaterThanOrEqual(1);
      // Lock released.
      expect(existsSync(paths.lockFile)).toBe(false);
    });
  });

  test("second SIGINT is hard: runAbort.signal flips, runtime sees aborted, idle entry recorded, worktree reset, lock released", async () => {
    await withInitedRepo(async ({ cwd, paths, worktreeRoot }) => {
      let captured: SignalHandlers | null = null;
      const installSignals = (h: SignalHandlers) => {
        captured = h;
        return () => {};
      };

      // The hard-path reset is `git reset --hard <checkpoint>` — it
      // reverts tracked files but does NOT touch untracked ones (per
      // `git/checkpoint.ts` docstring: "deliberately does not call git
      // clean"). To prove the reset ran, we mutate a tracked file
      // mid-cycle (test.sh exists from init); after the hard abort,
      // its contents must match the pre-cycle checkpoint.
      const tracked = join(worktreeRoot, "test.sh");
      const originalContents = readFileSync(tracked, "utf8");

      // The runtime: first call fires SIGINT once (graceful), checks
      // the signal is not aborted, then mutates a tracked file, then
      // fires a second SIGINT (hard), then observes the signal IS
      // aborted, and returns status: "aborted" (the real adapter would
      // do this via its child-abort path).
      let signalAtAbort: AbortSignal | undefined;
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          signalAtAbort = opts.signal;
          if (captured) void captured.onSignal("SIGINT");
          await new Promise((r) => setImmediate(r));
          expect(opts.signal?.aborted ?? false).toBe(false);
          // Mutate a tracked file BEFORE the hard abort — this is what
          // the hard-path `git reset --hard <checkpoint>` must revert.
          writeFileSync(tracked, "mutated mid-cycle — should be reverted");
          if (captured) void captured.onSignal("SIGINT");
          await new Promise((r) => setImmediate(r));
          expect(opts.signal?.aborted ?? false).toBe(true);
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 10,
            status: "aborted",
          };
        },
      };

      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );

      expect(r.kind).toBe("stopped-by-user");
      if (r.kind === "stopped-by-user") {
        expect(r.reason).toBe("hard");
      }
      // Both messages printed.
      expect(lines.some((l) => l.includes("finishing current cycle"))).toBe(true);
      expect(lines.some((l) => l.includes("received SIGINT again — aborting now"))).toBe(true);
      // Signal was actually aborted (the runtime saw it on the second SIGINT).
      expect(signalAtAbort?.aborted).toBe(true);
      // The mutated tracked file was reverted by the hard-path reset.
      expect(readFileSync(tracked, "utf8")).toBe(originalContents);
      // Cycle entry was still written (idle, per M1.2's abort short-circuit).
      const log = readFileSync(paths.logFile, "utf8").trim().split("\n");
      expect(log.length).toBeGreaterThanOrEqual(1);
      const lastEntry = JSON.parse(log[log.length - 1] ?? "{}");
      expect(lastEntry.status).toBe("idle");
      // Lock released.
      expect(existsSync(paths.lockFile)).toBe(false);
    });
  });

  test("SIGTERM is always hard: single signal aborts, worktree reset, lock released", async () => {
    await withInitedRepo(async ({ cwd, paths, worktreeRoot }) => {
      let captured: SignalHandlers | null = null;
      const installSignals = (h: SignalHandlers) => {
        captured = h;
        return () => {};
      };

      const tracked = join(worktreeRoot, "test.sh");
      const originalContents = readFileSync(tracked, "utf8");
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          writeFileSync(tracked, "mutated mid-cycle — should be reverted");
          if (captured) void captured.onSignal("SIGTERM");
          await new Promise((r) => setImmediate(r));
          // SIGTERM goes straight to hard — the signal is aborted on the
          // first call.
          expect(opts.signal?.aborted ?? false).toBe(true);
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 10,
            status: "aborted",
          };
        },
      };

      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );

      expect(r.kind).toBe("stopped-by-user");
      if (r.kind === "stopped-by-user") {
        expect(r.reason).toBe("hard");
      }
      expect(lines.some((l) => l.includes("received SIGTERM — aborting"))).toBe(true);
      expect(readFileSync(tracked, "utf8")).toBe(originalContents);
      expect(existsSync(paths.lockFile)).toBe(false);
    });
  });

  test("keep commit from cycle 1 is preserved when hard-abort fires during cycle 2", async () => {
    // Regression: previously, the `finally` block always ran
    // `resetToCommit(currentCheckpoint)` on hard-abort. When `currentCheckpoint`
    // was captured at the *start* of cycle 2 and cycle 1's commit had just
    // landed via `appendCycleEntry`, the reset target was the *pre-cycle-1*
    // checkpoint — silently destroying the kept commit. The fix refreshes
    // `currentCheckpoint` after each `appendCycleEntry` and gates the reset
    // on `HEAD === currentCheckpoint`; if HEAD moved (i.e. a commit was
    // produced) the reset becomes `git reset --hard HEAD` which preserves it.
    await withInitedRepo(async ({ cwd, paths, worktreeRoot }) => {
      let captured: SignalHandlers | null = null;
      const installSignals = (h: SignalHandlers) => {
        captured = h;
        return () => {};
      };

      // Cycle 1: keep (Scout returns a task, Worker commits, Gatekeeper keeps).
      // Cycle 2: Scout returns idle but only after a second pair of SIGINTs
      //          arrives (the runtime fires them, then resolves with aborted).
      let scoutCalls = 0;
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          if (opts.role === "worker") {
            writeFileSync(join(worktreeRoot, "kept.ts"), "export const k = 1;\n");
            runSync(worktreeRoot, "git", ["add", "kept.ts"]);
            runSync(worktreeRoot, "git", ["commit", "-q", "-m", "feat: kept"]);
            return {
              output: JSON.stringify({ commitHash: "ignored", notes: "added kept" }),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (opts.role === "gatekeeper") {
            return {
              output: JSON.stringify({
                status: "keep",
                reason: "criterion met",
                simplification: false,
                learnings: "kept commit one",
              }),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          // Scout. First call: task. Second call (cycle 2): fire two SIGINTs
          // mid-flight and return aborted — simulates a hard-abort racing the
          // boundary check after the previous cycle's kept commit landed.
          scoutCalls++;
          if (scoutCalls === 1) {
            return {
              output: JSON.stringify({
                kind: "task",
                what: "Add k",
                why: "needed",
                where: ["kept.ts"],
                successCriteria: "k is exported.",
                scopeJustification: "trivial",
              }),
              tokensUsed: 50,
              durationMs: 25,
              status: "ok",
            };
          }
          // Cycle 2: two SIGINTs back-to-back.
          if (captured) void captured.onSignal("SIGINT");
          await new Promise((r) => setImmediate(r));
          if (captured) void captured.onSignal("SIGINT");
          await new Promise((r) => setImmediate(r));
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 10,
            status: "aborted",
          };
        },
      };

      const checkpointBefore = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }).stdout.trim();

      const { io } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );

      expect(r.kind).toBe("stopped-by-user");
      if (r.kind === "stopped-by-user") {
        expect(r.reason).toBe("hard");
      }
      // Cycle 1's kept commit must still be HEAD — the hard-abort path must
      // NOT have reset to the pre-cycle-1 checkpoint.
      const headAfter = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }).stdout.trim();
      expect(headAfter).not.toBe(checkpointBefore);
      // The git log shows the feat: kept commit.
      const log = spawnSync("git", ["log", "--oneline", "-3"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }).stdout;
      expect(log).toContain("feat: kept");
      // The on-disk file from cycle 1 still exists.
      expect(existsSync(join(worktreeRoot, "kept.ts"))).toBe(true);
      // Cycle 1's log entry is on disk.
      const logged = readFileSync(paths.logFile, "utf8").trim().split("\n");
      const firstEntry = JSON.parse(logged[0] ?? "{}");
      expect(firstEntry.status).toBe("keep");
      expect(firstEntry.cycle).toBe(1);
    });
  });

  test("third+ SIGINT is ignored: no duplicate abort message, only one abort fires", async () => {
    await withInitedRepo(async ({ cwd }) => {
      let captured: SignalHandlers | null = null;
      const installSignals = (h: SignalHandlers) => {
        captured = h;
        return () => {};
      };
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          if (captured) {
            // Fire three SIGINTs back-to-back.
            void captured.onSignal("SIGINT");
            void captured.onSignal("SIGINT");
            void captured.onSignal("SIGINT");
          }
          await new Promise((r) => setImmediate(r));
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 10,
            status: "aborted",
          };
        },
      };
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );
      expect(r.kind).toBe("stopped-by-user");
      if (r.kind === "stopped-by-user") {
        // Three SIGINTs total — 1st graceful, 2nd hard, 3rd swallowed.
        // The exit reflects the hard path because `aborted` flipped on
        // the second call.
        expect(r.reason).toBe("hard");
      }
      // Exactly one graceful message + exactly one hard-abort message.
      const graceful = lines.filter((l) => l.includes("finishing current cycle"));
      const hard = lines.filter((l) => l.includes("aborting now"));
      expect(graceful).toHaveLength(1);
      expect(hard).toHaveLength(1);
    });
  });
});
