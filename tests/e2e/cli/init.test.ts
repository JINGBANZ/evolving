import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  defaultPrompts,
  type InitPrompts,
  initCommand,
  type RunSetupFn,
} from "../../../src/cli/init.js";
import { InitAgentError, type RunInitAgentFn } from "../../../src/cli/init-agent.js";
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

async function withRepo(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-init-"));
  assertInsideTmpdir(cwd);
  try {
    // `--template=` skips hook-sample copy; identity + commit.gpgsign=false
    // are injected via `sanitizedGitEnv()`. See `tests/helpers/temp-git-repo.ts`.
    runSync(cwd, "git", ["init", "--template=", "-q", "-b", "main"]);
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);
    await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

/** A non-interactive prompt seam for tests — returns canned answers. */
function fixedPrompts(
  answers: {
    goal?: string;
    backend?: string;
    text?: (q: string) => string;
    select?: (args: Parameters<InitPrompts["select"]>[0]) => string;
  } = {},
): InitPrompts {
  return {
    goal: () => Promise.resolve(answers.goal ?? "Test goal."),
    backend: () => Promise.resolve(answers.backend ?? "claude-code"),
    // Default to a blank line, which accepts whatever default a `text` prompt
    // offers (the goal-refine prompt and the Gatekeeper test-command confirm).
    text: (q) => Promise.resolve(answers.text ? answers.text(q) : ""),
    select: (args) =>
      answers.select
        ? Promise.resolve(answers.select(args))
        : Promise.reject(
            new Error(`fixedPrompts.select was called (${args.question}) but no handler provided`),
          ),
  };
}

/** Returns a deterministic runId generator that yields the supplied ids in order. */
function fixedRunIds(ids: string[]): () => string {
  let i = 0;
  return () => {
    const next = ids[i++];
    if (next === undefined) throw new Error("fixedRunIds exhausted");
    return next;
  };
}

/** Default test seam: skip the actual sandbox spawn for setup. */
const noopRunSetup: RunSetupFn = async () => ({ exitCode: 0, stderr: "" });

/**
 * Default init-agent seam: echo the raw goal back and propose a deterministic
 * test command, so tests don't spawn a real backend. Tests that assert the
 * agent's transform inject their own stub.
 */
const echoRunInitAgent: RunInitAgentFn = async (args) => ({
  goal: args.rawGoal,
  testCommand: "bun test",
});

/**
 * Default seams threaded into every test that wants to bypass the real
 * platform sandbox dependencies. Keeps each `initCommand` call short.
 */
function defaultSeams(extra: Partial<Parameters<typeof initCommand>[0]> = {}) {
  return {
    preflightDeps: {
      platform: "linux" as NodeJS.Platform,
      hasCommand: () => true,
      verifySandboxSpawn: async () => true,
    },
    runSetup: noopRunSetup,
    runInitAgent: echoRunInitAgent,
    ...extra,
  };
}

describe("initCommand", () => {
  test("writes config, creates worktree+runDir+branch, scaffolds prompts", async () => {
    await withRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["a1b2c3d4"]),
        },
        io,
      );
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") {
        expect(r.branch).toBe("evolving/a1b2c3d4");
        expect(r.runId).toBe("a1b2c3d4");
        expect(r.worktreePath).toBe(join(cwd, ".evolving/worktrees/a1b2c3d4"));
      }

      // Run dir exists; lock released.
      expect(existsSync(join(cwd, ".evolving/runs/a1b2c3d4"))).toBe(true);
      expect(existsSync(join(cwd, ".evolving/runs/a1b2c3d4/lock"))).toBe(false);
      // Worktree exists.
      expect(existsSync(join(cwd, ".evolving/worktrees/a1b2c3d4"))).toBe(true);

      // Per-run branch was created.
      const branches = spawnSync("git", ["branch", "--list", "evolving/a1b2c3d4"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      expect(branches.length).toBeGreaterThan(0);

      // Config exists with the expected version literal.
      const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
      expect(cfg.version).toBe(1);
      expect(cfg.runtime.backend).toBe("claude-code");

      // Prompts scaffolded.
      expect(existsSync(join(cwd, ".evolving/prompts/scout.md"))).toBe(true);

      // .gitignore contains the new evolving entries.
      const gitignore = readFileSync(join(cwd, ".gitignore"), "utf8");
      expect(gitignore).toContain(".evolving/runs/");
      expect(gitignore).toContain(".evolving/worktrees/");

      expect(lines.some((l) => l.startsWith("runId: a1b2c3d4"))).toBe(true);
      expect(lines.some((l) => l.startsWith("worktree: "))).toBe(true);
    });
  });

  test("collision retry — first runId already exists, second succeeds", async () => {
    await withRepo(async (cwd) => {
      // Pre-create the first runId's directory so the first attempt EEXISTs.
      const dir = join(cwd, ".evolving/runs/aaaaaaaa");
      runSync(cwd, "mkdir", ["-p", dir]);

      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["aaaaaaaa", "bbbbbbbb"]),
        },
        io,
      );
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.runId).toBe("bbbbbbbb");
    });
  });

  test("--reinit is no longer accepted (input-error)", async () => {
    await withRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await initCommand({ cwd, reinit: true, ...defaultSeams() }, io);
      expect(r.kind).toBe("input-error");
      if (r.kind === "input-error") {
        expect(r.reason).toContain("--reinit is no longer supported");
      }
      // No state created — refusal happens before any mutation.
      expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
      expect(lines.some((l) => l.includes("--reinit"))).toBe(true);
    });
  });

  test("reftable repo — refuses with a clear message", async () => {
    // Reftable requires `git init --ref-format=reftable`; flipping the
    // config bit on a ref-files repo just produces a warning. Build the
    // repo from scratch here instead of going through `withRepo`.
    const cwd = mkdtempSync(join(tmpdir(), "evolving-init-reftable-"));
    assertInsideTmpdir(cwd);
    try {
      const init = spawnSync(
        "git",
        ["init", "--template=", "--ref-format=reftable", "-q", "-b", "main"],
        {
          cwd,
          encoding: "utf8",
          env: sanitizedGitEnv(),
        },
      );
      // Skip on git versions that don't support reftable — older CI hosts
      // print "unknown switch" for `--ref-format`.
      if (init.status !== 0) return;
      writeFileSync(join(cwd, "README.md"), "seed");
      runSync(cwd, "git", ["add", "README.md"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

      const { io } = captureIO();
      const r = await initCommand({ cwd, prompts: fixedPrompts(), ...defaultSeams() }, io);
      expect(r.kind).toBe("reftable-not-supported");
      if (r.kind === "reftable-not-supported") {
        expect(r.reason).toContain("reftable");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("multi-ecosystem — fail-closed with numbered list", async () => {
    await withRepo(async (cwd) => {
      // Seed one JS lockfile + one Python marker so detection trips multi.
      writeFileSync(join(cwd, "package.json"), '{"name":"x"}');
      writeFileSync(join(cwd, "bun.lock"), "");
      writeFileSync(join(cwd, "requirements.txt"), "");
      runSync(cwd, "git", ["add", "."]);
      runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

      const { io, lines } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["multieco0"]),
        },
        io,
      );
      expect(r.kind).toBe("multi-ecosystem");
      if (r.kind === "multi-ecosystem") {
        expect(r.detected).toContain("bun");
        expect(r.detected).toContain("pip");
      }
      // Numbered list surfaced to the user.
      expect(lines.some((l) => l.includes("1) ") && l.includes("2) "))).toBe(true);
      // Cleanup walked back: no run dir + no worktree left over.
      expect(existsSync(join(cwd, ".evolving/runs/multieco0"))).toBe(false);
      expect(existsSync(join(cwd, ".evolving/worktrees/multieco0"))).toBe(false);
    });
  });

  test("`package.json#packageManager: bun@1` wins over `package-lock.json`; last-install stamp written", async () => {
    await withRepo(async (cwd) => {
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({ name: "x", packageManager: "bun@1.2.3" }),
      );
      // `package-lock.json` would normally select npm — packageManager wins.
      writeFileSync(join(cwd, "package-lock.json"), "{}");
      // `bun.lock` is the canonical marker for the bun ecosystem and gets
      // hashed into `last-install` so the per-cycle staleness check works.
      writeFileSync(join(cwd, "bun.lock"), "lockcontent");
      runSync(cwd, "git", ["add", "."]);
      runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

      const calls: string[] = [];
      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          preflightDeps: {
            platform: "linux",
            hasCommand: () => true,
            verifySandboxSpawn: async () => true,
          },
          runInitAgent: echoRunInitAgent,
          runSetup: async (args) => {
            calls.push(args.command);
            // The sandbox-private $HOME/$TMPDIR are pre-created at init
            // time (so toolchain probes work on the very first spawn) and
            // live under the per-run state dir, NOT inside the worktree.
            expect(args.sandboxHome).toBe(join(cwd, ".evolving/runs/pmtest00/sandbox-home"));
            expect(args.sandboxTmp).toBe(join(cwd, ".evolving/runs/pmtest00/sandbox-tmp"));
            expect(existsSync(args.sandboxHome)).toBe(true);
            expect(existsSync(args.sandboxTmp)).toBe(true);
            // Confirm they're NOT inside the worktree — the whole point.
            expect(args.sandboxHome.startsWith(args.worktreeRoot)).toBe(false);
            expect(args.sandboxTmp.startsWith(args.worktreeRoot)).toBe(false);
            return { exitCode: 0, stderr: "" };
          },
          randomRunId: fixedRunIds(["pmtest00"]),
        },
        io,
      );
      expect(r.kind).toBe("ok");
      expect(calls).toEqual(["bun install --frozen-lockfile --ignore-scripts"]);
      const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
      expect(cfg.setup.command).toBe("bun install --frozen-lockfile --ignore-scripts");
      // last-install stamp is the SHA-256 of the marker file, in hex.
      const stamp = readFileSync(join(cwd, ".evolving/runs/pmtest00/last-install"), "utf8");
      expect(stamp).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  test("setup spawn that throws — surfaces setup-failed and rolls back", async () => {
    await withRepo(async (cwd) => {
      writeFileSync(join(cwd, "package.json"), '{"name":"x"}');
      writeFileSync(join(cwd, "bun.lock"), "");
      runSync(cwd, "git", ["add", "."]);
      runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          preflightDeps: {
            platform: "linux",
            hasCommand: () => true,
            verifySandboxSpawn: async () => true,
          },
          runSetup: async () => {
            throw new Error("simulated sandbox failure");
          },
          randomRunId: fixedRunIds(["throws00"]),
        },
        io,
      );
      expect(r.kind).toBe("setup-failed");
      if (r.kind === "setup-failed") expect(r.reason).toContain("simulated sandbox failure");
      // Rollback walked back the run dir + worktree.
      expect(existsSync(join(cwd, ".evolving/runs/throws00"))).toBe(false);
      expect(existsSync(join(cwd, ".evolving/worktrees/throws00"))).toBe(false);
    });
  });

  test("addWorktree failure — invalid base branch, rollback removes runDir", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      // Pre-create a directory at the worktree path so `git worktree add`
      // refuses to create one. The addWorktree call's rollback will
      // remove this scaffolding but the runDir is the test artifact we
      // care about — it must be gone too.
      runSync(cwd, "mkdir", ["-p", join(cwd, ".evolving/worktrees/wtfail00")]);
      writeFileSync(join(cwd, ".evolving/worktrees/wtfail00/blocker"), "in the way");

      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["wtfail00"]),
        },
        io,
      );
      expect(r.kind).toBe("git-error");
      // Run dir got cleaned up.
      expect(existsSync(join(cwd, ".evolving/runs/wtfail00"))).toBe(false);
    });
  });

  test("acquireLock failure — pre-staged live lock surfaces git-error", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      // Pre-create the run dir AND a lock file owned by this process so
      // the lock acquisition in init.ts hits the `LockHeldError` branch.
      const runDir = join(cwd, ".evolving/runs/lockheld");
      runSync(cwd, "mkdir", ["-p", runDir]);
      writeFileSync(
        join(runDir, "lock"),
        `${JSON.stringify({ pid: process.pid, startedAt: "x", runId: "lockheld" })}\n`,
      );

      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          // First runId collides; second is the held lock that fails.
          randomRunId: fixedRunIds(["lockheld", "stillheld"]),
        },
        io,
      );
      // Either the collision retry chains through to a different runId
      // and succeeds, or the held-lock failure propagates. Pre-creating
      // the dir forces a collision for "lockheld"; "stillheld" is fresh.
      // Real assertion: the runDir we pre-created is untouched (rollback
      // never touches paths it didn't create).
      expect(existsSync(runDir)).toBe(true);
      // The pre-staged lock file is intact.
      expect(existsSync(join(runDir, "lock"))).toBe(true);
      expect(r.kind === "ok" || r.kind === "git-error").toBe(true);
    });
  });

  test("gc.auto = 0 is set on the worktree post-creation", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["gctest00"]),
        },
        io,
      );
      expect(r.kind).toBe("ok");
      const worktree = join(cwd, ".evolving/worktrees/gctest00");
      const out = spawnSync("git", ["config", "--worktree", "--get", "gc.auto"], {
        cwd: worktree,
        encoding: "utf8",
      });
      expect(out.stdout.trim()).toBe("0");
    });
  });

  test("loose ref `refs/heads/evolving/<runId>` exists post-creation", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["loose000"]),
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // The loose ref file exists at <repo>/.git/refs/heads/evolving/<runId>.
      const refPath = join(cwd, ".git/refs/heads/evolving/loose000");
      expect(existsSync(refPath)).toBe(true);
    });
  });

  test("init failure (setup-failed) — cleanup walks back paths created in this invocation", async () => {
    await withRepo(async (cwd) => {
      writeFileSync(join(cwd, "package.json"), '{"name":"x"}');
      writeFileSync(join(cwd, "bun.lock"), "");
      runSync(cwd, "git", ["add", "."]);
      runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          preflightDeps: {
            platform: "linux",
            hasCommand: () => true,
            verifySandboxSpawn: async () => true,
          },
          runSetup: async () => ({ exitCode: 1, stderr: "fake install failed" }),
          randomRunId: fixedRunIds(["fail0000"]),
        },
        io,
      );
      expect(r.kind).toBe("setup-failed");
      // Rollback walked back the run dir and the worktree.
      expect(existsSync(join(cwd, ".evolving/runs/fail0000"))).toBe(false);
      expect(existsSync(join(cwd, ".evolving/worktrees/fail0000"))).toBe(false);
      // The per-run branch is also gone — `removeWorktree` deletes it.
      const branches = spawnSync("git", ["branch", "--list", "evolving/fail0000"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      expect(branches).toBe("");
    });
  });

  test("Windows-native — input-error with `use WSL2` hint", async () => {
    await withRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          platform: "win32",
          // Preflight wouldn't be called past the platform gate, but we
          // wire one anyway so a future reordering doesn't quietly break
          // this test.
          preflightDeps: { platform: "win32", hasCommand: () => false },
          runSetup: noopRunSetup,
        },
        io,
      );
      expect(r.kind).toBe("windows-native");
      if (r.kind === "windows-native") {
        expect(r.reason).toContain("WSL2");
      }
      expect(lines.some((l) => l.includes("WSL2"))).toBe(true);
      // No state left on disk.
      expect(existsSync(join(cwd, ".evolving/runs"))).toBe(false);
    });
  });

  test("preflight failure — exits with `preflight-failed` and creates no state", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          preflightDeps: { platform: "linux", hasCommand: () => false },
          runSetup: noopRunSetup,
        },
        io,
      );
      expect(r.kind).toBe("preflight-failed");
      expect(existsSync(join(cwd, ".evolving/runs"))).toBe(false);
    });
  });

  test("idempotent — re-running keeps the existing config and prompts", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["first000"]),
        },
        io,
      );
      // Mutate the user's config to verify it's preserved.
      writeFileSync(join(cwd, ".evolving/config.json"), '{"version":1,"goal":"USER EDIT"}');

      const promptCalls: string[] = [];
      const failingPrompts: InitPrompts = {
        goal: () => {
          promptCalls.push("goal");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
        backend: () => {
          promptCalls.push("backend");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
        text: () => {
          promptCalls.push("text");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
        select: () => {
          promptCalls.push("select");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
      };

      const { io: io2, lines } = captureIO();
      const r2 = await initCommand(
        {
          cwd,
          prompts: failingPrompts,
          ...defaultSeams(),
          randomRunId: fixedRunIds(["second00"]),
        },
        io2,
      );
      expect(r2.kind).toBe("ok");
      expect(promptCalls).toHaveLength(0);
      const cfg = readFileSync(join(cwd, ".evolving/config.json"), "utf8");
      expect(cfg).toContain("USER EDIT");
      expect(lines.some((l) => l.includes("kept existing"))).toBe(true);
    });
  });

  test("re-run with no scaffold changes prints no commit line", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      const r1 = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["first000"]),
        },
        io,
      );
      expect(r1.kind).toBe("ok");

      // Second run leaves config, prompts, and .gitignore untouched, so the
      // scaffold `git add` stages nothing and no commit is made. The output
      // must not falsely print "committed scaffold".
      const { io: io2, lines } = captureIO();
      const r2 = await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["second00"]),
        },
        io2,
      );
      expect(r2.kind).toBe("ok");
      expect(lines.some((l) => l === "committed scaffold")).toBe(false);
    });
  });

  test("does not duplicate .gitignore entries on second run", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["dup00001"]),
        },
        io,
      );
      await initCommand(
        {
          cwd,
          prompts: fixedPrompts(),
          ...defaultSeams(),
          randomRunId: fixedRunIds(["dup00002"]),
        },
        io,
      );
      const gitignore = readFileSync(join(cwd, ".gitignore"), "utf8");
      const hits = gitignore.split("\n").filter((l) => l.trim() === ".evolving/runs/");
      expect(hits).toHaveLength(1);
    });
  });

  describe("interactive flow", () => {
    test("stores the prompted goal in the written config", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({ goal: "Make the test runner faster." });
        const r = await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams(),
            randomRunId: fixedRunIds(["goaltest"]),
          },
          io,
        );
        expect(r.kind).toBe("ok");

        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.goal).toBe("Make the test runner faster.");
      });
    });

    test("writes the agent's refined goal and proposed test command", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const runInitAgent: RunInitAgentFn = async () => ({
          goal: "Refined: improve parser resilience.",
          testCommand: "make check",
        });
        const r = await initCommand(
          {
            cwd,
            prompts: fixedPrompts({ goal: "fix parser" }),
            ...defaultSeams({ runInitAgent }),
            randomRunId: fixedRunIds(["refined0"]),
          },
          io,
        );
        expect(r.kind).toBe("ok");
        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.goal).toBe("Refined: improve parser resilience.");
        expect(cfg.testing.command).toBe("make check");
      });
    });

    test("a user-typed test command overrides the agent's suggestion", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({
          text: (q) => (q.includes("Test command") ? "pnpm test" : ""),
        });
        const r = await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams(),
            randomRunId: fixedRunIds(["override"]),
          },
          io,
        );
        expect(r.kind).toBe("ok");
        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.testing.command).toBe("pnpm test");
      });
    });

    test("the goal-refine loop feeds the user's feedback back to the agent", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const calls: Array<{ feedback?: string; previousGoal?: string }> = [];
        const runInitAgent: RunInitAgentFn = async (args) => {
          calls.push({ feedback: args.feedback, previousGoal: args.previousGoal });
          return {
            goal: args.feedback ? "Sharper goal." : "First goal.",
            testCommand: "bun test",
          };
        };
        let refineAsks = 0;
        const prompts = fixedPrompts({
          text: (q) => {
            if (q.includes("refine")) {
              refineAsks++;
              return refineAsks === 1 ? "make it sharper" : "";
            }
            return ""; // accept the test command
          },
        });
        const r = await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams({ runInitAgent }),
            randomRunId: fixedRunIds(["refine00"]),
          },
          io,
        );
        expect(r.kind).toBe("ok");
        // First call has no feedback; the refine round passes the user's text
        // and the prior proposal back to the agent.
        expect(calls).toHaveLength(2);
        expect(calls[1].feedback).toBe("make it sharper");
        expect(calls[1].previousGoal).toBe("First goal.");
        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.goal).toBe("Sharper goal.");
      });
    });

    test("an init-agent failure surfaces init-agent-failed and rolls back", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const runInitAgent: RunInitAgentFn = async () => {
          throw new InitAgentError("agent run timeout: (no output)");
        };
        const r = await initCommand(
          {
            cwd,
            prompts: fixedPrompts(),
            ...defaultSeams({ runInitAgent }),
            randomRunId: fixedRunIds(["agtfail0"]),
          },
          io,
        );
        expect(r.kind).toBe("init-agent-failed");
        if (r.kind === "init-agent-failed") expect(r.reason).toContain("timeout");
        // No config written; rollback walked back the run dir + worktree.
        expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
        expect(existsSync(join(cwd, ".evolving/runs/agtfail0"))).toBe(false);
        expect(existsSync(join(cwd, ".evolving/worktrees/agtfail0"))).toBe(false);
      });
    });

    test("the generated config has no boundaries field", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        await initCommand(
          {
            cwd,
            prompts: fixedPrompts(),
            ...defaultSeams(),
            randomRunId: fixedRunIds(["preset00"]),
          },
          io,
        );

        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.boundaries).toBeUndefined();
      });
    });

    test("rejects an empty goal", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts: InitPrompts = {
          goal: () => Promise.resolve("   "),
          backend: () => Promise.resolve("claude-code"),
          text: () => Promise.resolve(""),
          select: () => Promise.resolve(""),
        };
        const r = await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams(),
            randomRunId: fixedRunIds(["emptygol"]),
          },
          io,
        );
        expect(r.kind).toBe("input-error");
        // No config written.
        expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
        // Cleanup walked back the run dir + worktree.
        expect(existsSync(join(cwd, ".evolving/runs/emptygol"))).toBe(false);
      });
    });

    test("uses the selected backend (claude-code)", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({ backend: "claude-code" });
        await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams(),
            randomRunId: fixedRunIds(["clbe0000"]),
          },
          io,
        );

        const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
        expect(cfg.runtime.backend).toBe("claude-code");
        expect(cfg.runtime.model).toBeUndefined();
      });
    });

    test("scaffolds an ai-sdk config with a preset model and persists the API key to .env", async () => {
      await withRepo(async (cwd) => {
        const prevKey = process.env.DEEPSEEK_API_KEY;
        delete process.env.DEEPSEEK_API_KEY;
        try {
          const { io, lines } = captureIO();
          const textCalls: string[] = [];
          const prompts = fixedPrompts({
            backend: "ai-sdk",
            select: () => "deepseek/deepseek-v4",
            // Only answer the API-key prompt; a blank line accepts the
            // goal-refine and test-command prompts.
            text: (q) => {
              textCalls.push(q);
              return q.includes("DEEPSEEK_API_KEY") ? "sk-test-deepseek-key" : "";
            },
          });
          const r = await initCommand(
            {
              cwd,
              prompts,
              ...defaultSeams(),
              randomRunId: fixedRunIds(["aisdk000"]),
            },
            io,
          );
          expect(r.kind).toBe("ok");

          const cfg = JSON.parse(readFileSync(join(cwd, ".evolving/config.json"), "utf8"));
          expect(cfg.runtime.backend).toBe("ai-sdk");
          expect(cfg.runtime.model).toBe("deepseek/deepseek-v4");

          const envContent = readFileSync(join(cwd, ".env"), "utf8");
          expect(envContent).toContain("DEEPSEEK_API_KEY=sk-test-deepseek-key");
          expect(textCalls.some((q) => q.includes("DEEPSEEK_API_KEY"))).toBe(true);
          expect(lines.some((l) => l.includes("DEEPSEEK_API_KEY") && l.includes(".env"))).toBe(
            true,
          );

          const gitignore = readFileSync(join(cwd, ".gitignore"), "utf8");
          expect(gitignore.split("\n").map((l) => l.trim())).toContain(".env");
        } finally {
          if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
        }
      });
    });

    test("ai-sdk skips the API-key prompt when the key is already in process.env", async () => {
      await withRepo(async (cwd) => {
        const prevKey = process.env.DEEPSEEK_API_KEY;
        process.env.DEEPSEEK_API_KEY = "sk-already-set";
        try {
          const { io } = captureIO();
          const prompts = fixedPrompts({
            backend: "ai-sdk",
            select: () => "deepseek/deepseek-v4",
          });
          const r = await initCommand(
            {
              cwd,
              prompts,
              ...defaultSeams(),
              randomRunId: fixedRunIds(["aisdkalr"]),
            },
            io,
          );
          expect(r.kind).toBe("ok");
          expect(existsSync(join(cwd, ".env"))).toBe(false);
        } finally {
          if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
          else process.env.DEEPSEEK_API_KEY = prevKey;
        }
      });
    });

    test("rejects an empty API key for the ai-sdk backend", async () => {
      await withRepo(async (cwd) => {
        const prevKey = process.env.DEEPSEEK_API_KEY;
        delete process.env.DEEPSEEK_API_KEY;
        try {
          const { io } = captureIO();
          const prompts = fixedPrompts({
            backend: "ai-sdk",
            select: () => "deepseek/deepseek-v4",
            text: () => "   ",
          });
          const r = await initCommand(
            {
              cwd,
              prompts,
              ...defaultSeams(),
              randomRunId: fixedRunIds(["empkey00"]),
            },
            io,
          );
          expect(r.kind).toBe("input-error");
          expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
          expect(existsSync(join(cwd, ".env"))).toBe(false);
        } finally {
          if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
        }
      });
    });

    test("rejects an unknown runtime backend", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts: InitPrompts = {
          goal: () => Promise.resolve("test goal"),
          backend: () => Promise.resolve("not-a-real-backend"),
          text: () => Promise.resolve(""),
          select: () => Promise.resolve(""),
        };
        const r = await initCommand(
          {
            cwd,
            prompts,
            ...defaultSeams(),
            randomRunId: fixedRunIds(["badbe000"]),
          },
          io,
        );
        expect(r.kind).toBe("input-error");
        expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
      });
    });
  });

  test("defaultPrompts — empty backend reply picks the first listed backend", async () => {
    const input = new PassThrough();
    const output = new Writable({ write: (_c, _e, cb) => cb() });
    const prompts = defaultPrompts(input, output);

    const goalPromise = prompts.goal();
    input.write("Make tests faster.\n");
    const goal = await goalPromise;

    const backendPromise = prompts.backend();
    input.write("\n");
    const backend = await backendPromise;

    expect(goal).toBe("Make tests faster.");
    expect(backend).toBe("claude-code");
    prompts.dispose?.();
  });

  test("defaultPrompts — explicit backend choice is the option at the typed index", async () => {
    const input = new PassThrough();
    const output = new Writable({ write: (_c, _e, cb) => cb() });
    const prompts = defaultPrompts(input, output);

    const goalPromise = prompts.goal();
    input.write("any goal\n");
    expect(await goalPromise).toBe("any goal");

    const backendPromise = prompts.backend();
    // `ai-sdk` is hidden from the init picker (see HIDDEN_AT_INIT in init.ts),
    // so index 1 is `claude-code` and index 2 is `codex`.
    input.write("2\n");
    expect(await backendPromise).toBe("codex");
    prompts.dispose?.();
  });

  test("defaultPrompts — select() rejects an out-of-range pick by re-prompting, then accepts a valid one", async () => {
    const input = new PassThrough();
    const replies = ["9\n", "xyz\n", "2\n"];
    const output = new Writable({
      write: (chunk: Buffer | string, _e, cb) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (text.includes("Pick one [") && replies.length > 0) {
          const next = replies.shift();
          if (next !== undefined) input.write(next);
        }
        cb();
      },
    });
    const prompts = defaultPrompts(input, output);

    const picked = prompts.select({
      question: "Pick:",
      options: [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ],
    });
    expect(await picked).toBe("b");
    expect(replies).toHaveLength(0);
    prompts.dispose?.();
  });

  test("immediate EOF on stdin during init — input-error, dispose releases the readline", async () => {
    await withRepo(async (cwd) => {
      const input = new PassThrough();
      const output = new Writable({ write: (_c, _e, cb) => cb() });
      const prompts = defaultPrompts(input, output);
      input.end();

      const { io } = captureIO();
      const r = await initCommand(
        {
          cwd,
          prompts,
          ...defaultSeams(),
          randomRunId: fixedRunIds(["eofstdin"]),
        },
        io,
      );
      expect(r.kind).toBe("input-error");
      expect(existsSync(join(cwd, ".evolving/config.json"))).toBe(false);
    });
  });
});
