import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import { initCommand } from "../../../src/cli/init.js";
import { makeProcessSignalHandler, runCommand } from "../../../src/cli/run.js";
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

async function withInitedRepo(
  fn: (cwd: string) => Promise<void>,
  opts: { tag?: string; testCommand?: string } = {},
): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-cli-run-"));
  assertInsideTmpdir(cwd);
  try {
    runSync(cwd, "git", ["init", "-q", "-b", "main"]);
    runSync(cwd, "git", ["config", "--local", "user.email", "t@t.local"]);
    runSync(cwd, "git", ["config", "--local", "user.name", "T"]);
    runSync(cwd, "git", ["config", "--local", "commit.gpgsign", "false"]);
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

    await initCommand(
      {
        cwd,
        tag: opts.tag,
        prompts: {
          goal: () => Promise.resolve("test goal"),
          backend: () => Promise.resolve("claude-cli"),
          text: () => Promise.resolve(""),
          select: () => Promise.resolve(""),
        },
      },
      { print: () => {} },
    );

    // Replace the default `npm test` command with a passing shell script.
    const testScript = "test.sh";
    writeFileSync(
      join(cwd, testScript),
      `#!/bin/sh
echo "5 pass"
echo "All files | 95 |"
exit 0
`,
    );
    runSync(cwd, "chmod", ["+x", testScript]);
    const cfgPath = join(cwd, "evolving.config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.testing.command = opts.testCommand ?? "sh test.sh";
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    // Commit the changes so the working tree stays clean.
    runSync(cwd, "git", ["add", "."]);
    runSync(cwd, "git", ["commit", "-q", "-m", "scaffold"]);

    await fn(cwd);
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

describe("runCommand — preflight", () => {
  test("aborts with branch-error when not on evolving/<tag>", async () => {
    await withInitedRepo(async (cwd) => {
      runSync(cwd, "git", ["checkout", "-q", "main"]);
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
        expect(r.reason).toContain("evolving/main");
      }
    });
  });

  test("aborts with dirty-tree when working tree has uncommitted changes", async () => {
    await withInitedRepo(async (cwd) => {
      writeFileSync(join(cwd, "scratch.txt"), "uncommitted");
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

  test("aborts with config-error when evolving.config.json is missing", async () => {
    await withInitedRepo(async (cwd) => {
      rmSync(join(cwd, "evolving.config.json"));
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

describe("runCommand — single-cycle (--once)", () => {
  test("runs one idle cycle and writes it to the log", async () => {
    await withInitedRepo(async (cwd) => {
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

      const logPath = join(cwd, "evolving.log.jsonl");
      expect(existsSync(logPath)).toBe(true);
      const logged = readFileSync(logPath, "utf8").trim().split("\n");
      expect(logged).toHaveLength(1);
      const entry = JSON.parse(logged[0] ?? "{}");
      expect(entry.status).toBe("idle");
      expect(entry.cycle).toBe(1);
      expect(lines.some((l) => l.includes("cycle 1"))).toBe(true);
    });
  });

  test("releases the lock on exit", async () => {
    await withInitedRepo(async (cwd) => {
      const { io } = captureIO();
      await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(existsSync(join(cwd, ".evolving/lock"))).toBe(false);
    });
  });
});

describe("runCommand — loop safety caps", () => {
  test("exits with stopped after maxCyclesWithoutProgress consecutive non-keep cycles", async () => {
    await withInitedRepo(async (cwd) => {
      // Tighten the cap to 2 so we don't burn time.
      const cfgPath = join(cwd, "evolving.config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxCyclesWithoutProgress = 2;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", "evolving.config.json"]);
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
    await withInitedRepo(async (cwd) => {
      const cfgPath = join(cwd, "evolving.config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxTotalTokens = 50; // very small
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", "evolving.config.json"]);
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

describe("runCommand — lockfile contention", () => {
  test("aborts with lock-held when another live PID owns the lock", async () => {
    await withInitedRepo(async (cwd) => {
      // Stage a lock file pointing at the current process — we are alive,
      // so isPidAlive returns true and the lock is rejected.
      const lockPath = join(cwd, ".evolving/lock");
      runSync(cwd, "mkdir", ["-p", join(cwd, ".evolving")]);
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: process.pid, startedAt: "x", tag: "main" })}\n`,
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
    await withInitedRepo(async (cwd) => {
      // PID 99999999 is very-likely-dead on any reasonable system.
      const lockPath = join(cwd, ".evolving/lock");
      runSync(cwd, "mkdir", ["-p", join(cwd, ".evolving")]);
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: 99_999_999, startedAt: "x", tag: "main" })}\n`,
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

describe("runCommand — coverage gaps from production paths", () => {
  test("surfaces a malformed-line count from loadHistory between iterations", async () => {
    await withInitedRepo(async (cwd) => {
      // Pre-seed the log with one bad line. loadHistory counts it as
      // malformedSkipped; runCommand prints the count once per iteration.
      const logPath = join(cwd, "evolving.log.jsonl");
      writeFileSync(logPath, "{ this is not valid json\n");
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
    await withInitedRepo(async (cwd) => {
      // Cycle 1: idle. Cycle 2: keep (resets counter to 0 — covers line 186).
      // Cycle 3: idle, idle, idle (3 in a row trips maxCyclesWithoutProgress=3).
      const cfgPath = join(cwd, "evolving.config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxCyclesWithoutProgress = 3;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", "evolving.config.json"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "tighten cap"]);

      let call = 0;
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          call++;
          // Cycle 2 is the only keep cycle. We detect "keep cycle in progress"
          // by checking which agent role this call is for.
          const isWorkerCall = opts.tools.some((t) => t.name === "writeFile");
          const isGatekeeperCall = !isWorkerCall && opts.input.includes("## Task under review");
          if (isWorkerCall) {
            // The Worker phase only fires on cycle 2 (cycle 1 was idle, cycles
            // 3-5 are also idle). Make a real commit so DiffStats are valid.
            writeFileSync(join(cwd, "feat.ts"), "x;\n");
            runSync(cwd, "git", ["add", "feat.ts"]);
            runSync(cwd, "git", ["commit", "-q", "-m", "feat"]);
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
              generalizable: true,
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

  test("makeProcessSignalHandler runs cleanup, then exits 130 — even when cleanup throws", async () => {
    // The closure body of the production signal handler:
    //   1. await handlers.onSignal(signal)
    //   2. always exit(130) (via .finally) regardless of cleanup outcome
    // We can't fire a real SIGINT in a test (it'd kill the runner), so we
    // exercise the closure directly with a fake `exit` and a cleanup that
    // throws to assert the .finally semantics.
    const seen: { signal?: NodeJS.Signals; cleanupCalled: boolean; exitCode?: number } = {
      cleanupCalled: false,
    };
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
    );
    handler("SIGINT");
    // Wait one event-loop tick for the .finally microtask.
    await new Promise((r) => setTimeout(r, 0));

    expect(seen.signal).toBe("SIGINT");
    expect(seen.cleanupCalled).toBe(true);
    expect(seen.exitCode).toBe(130); // exit fired despite cleanup throwing
  });

  test("default signal handlers register on process and unregister cleanly", async () => {
    // Exercise the production path: don't override installSignalHandlers, so
    // defaultInstallSignalHandlers runs. Verify it returns a working remove
    // function (after which `process` has no leftover SIGINT/SIGTERM listeners
    // from this run). We never actually fire the signal — that would kill
    // the test runner.
    await withInitedRepo(async (cwd) => {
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
});

describe("runCommand — signal handling", () => {
  test("SIGINT mid-run resets to checkpoint, releases lock, and stops the loop", async () => {
    await withInitedRepo(async (cwd) => {
      let captured: { onSignal: (s: NodeJS.Signals) => Promise<void> } | null = null;
      const installSignals = (h: { onSignal: (s: NodeJS.Signals) => Promise<void> }) => {
        captured = h;
        return () => {};
      };

      // Runtime returns idle. We fire SIGINT after the first cycle, before
      // the loop reads history for the next iteration. The handler resets
      // (no-op since the cycle was idle) and releases the lock; the loop
      // observes `interrupted` and exits cleanly.
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          // Fire the signal during the first agent call — the cycle is
          // already past `getCurrentCommitHash`, so currentCheckpoint is set.
          if (captured) {
            // Schedule the handler to run after this microtask resolves so
            // the cycle's state is fully wired before the reset attempt.
            setImmediate(() => {
              if (captured) void captured.onSignal("SIGINT");
            });
          }
          return {
            output: JSON.stringify(idleScout),
            tokensUsed: 100,
            durationMs: 50,
            status: "ok",
          };
        },
      };

      const { io } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );
      // The loop ran one cycle, the SIGINT handler set `interrupted`, and the
      // next iteration check exited the while.
      expect(r.kind).toBe("ok");
      // Lock file was released by the handler (and again by `finally`).
      expect(existsSync(join(cwd, ".evolving/lock"))).toBe(false);
    });
  });

  test("re-entrant signal: a second SIGINT does not race a second reset", async () => {
    await withInitedRepo(async (cwd) => {
      let captured: { onSignal: (s: NodeJS.Signals) => Promise<void> } | null = null;
      const installSignals = (h: { onSignal: (s: NodeJS.Signals) => Promise<void> }) => {
        captured = h;
        return () => {};
      };
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          if (captured) {
            // Fire SIGINT twice in quick succession.
            void captured.onSignal("SIGINT");
            void captured.onSignal("SIGINT");
          }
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
      expect(r.kind).toBe("ok");
      // Only one "received SIGINT" message — the re-entrancy guard tripped
      // on the second invocation.
      const received = lines.filter((l) => l.includes("received SIGINT"));
      expect(received).toHaveLength(1);
    });
  });
});
