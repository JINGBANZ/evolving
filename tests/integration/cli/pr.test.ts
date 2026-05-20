/**
 * Integration coverage for `evolving pr` (M2.2).
 *
 * Every test stubs the agent runtime + the git invocations + the gh spawn
 * so nothing actually shells out. The plumbing under test:
 *
 *   - selector resolution (auto-resolve / ambiguous)
 *   - commit enumeration + empty-range bail
 *   - `gh` presence check
 *   - dry-run skips push / gh
 *   - happy path drives push + gh, returns URL
 *   - schema-fail surfaces as `agent-failed`
 *   - SIGINT during the agent call → `aborted` + runtime signal observed
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import { defaultSpawnFn, prCommand, type SpawnFn, type SpawnResult } from "../../../src/cli/pr.js";
import { defaultInstallSignalHandlers, type SignalHandlers } from "../../../src/cli/run.js";
import type { PrWriterOutput } from "../../../src/schema/agent-output.js";

function withTempDir(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-pr-"));
  return fn(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

function writeBaseConfig(cwd: string): void {
  const cfg = {
    version: 1,
    goal: "make the parser robust",
    testing: { command: "bun test", coverageThreshold: 0 },
    runtime: {
      backend: "claude-cli",
      timeoutMinutes: 30,
      timeBudget: { scout: 1, worker: 2, gatekeeper: 1 },
    },
    safety: { maxCyclesWithoutProgress: 10, maxTokensPerCycle: 100000, maxTotalTokens: 1000000 },
    retrospect: { windowSize: 10 },
    metrics: {},
  };
  writeFileSync(join(cwd, "evolving.config.json"), JSON.stringify(cfg, null, 2));
}

/**
 * Sets up the per-run state tree under `.evolving/runs/<runId>/` so the
 * resolver finds it. We don't need a real worktree — the runGit seam fakes
 * out every git invocation.
 */
function seedRun(cwd: string, runId = "deadbeef"): void {
  mkdirSync(join(cwd, ".evolving", "runs", runId), { recursive: true });
}

const validOutput: PrWriterOutput = {
  title: "feat(parser): handle empty input",
  body: "Summary\n\n## Commits\n\n- abc1234 fix parser\n\n## Test plan\n\n- bun run gate",
};

/**
 * Fake runtime that returns successive outputs from a queue. Used to model
 * the schema-retry path: pass `["not json", "still not json"]` to fail both
 * the first and the retry attempt.
 */
function queueRuntime(
  outputs: Array<{ output: string; status?: AgentResult["status"] }>,
  observed?: { signal?: AbortSignal | null; calls: number },
): AgentRuntime {
  let i = 0;
  return {
    async run(opts: AgentRunOptions): Promise<AgentResult> {
      if (observed) {
        observed.calls++;
        observed.signal = opts.signal ?? null;
      }
      const next = outputs[Math.min(i, outputs.length - 1)] ?? { output: "" };
      i++;
      return {
        output: next.output,
        tokensUsed: 0,
        durationMs: 1,
        status: next.status ?? "ok",
      };
    },
  };
}

function fakeRuntime(output: PrWriterOutput): AgentRuntime {
  return queueRuntime([{ output: JSON.stringify(output) }]);
}

/**
 * Records every git invocation. By default returns the commit-log output
 * for `git log --reverse --pretty=%h %s ...` and empty string for
 * everything else (diff-stat / push); tests can override.
 */
function makeRunGitFn(opts: {
  commitLog?: string;
  diffStat?: string;
  pushFails?: boolean;
  logThrows?: Error;
  pushThrows?: Error;
}) {
  const calls: string[][] = [];
  const fn = async (_cwd: string, args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === "log") {
      if (opts.logThrows) throw opts.logThrows;
      return opts.commitLog ?? "";
    }
    if (args[0] === "diff") return opts.diffStat ?? "";
    if (args[0] === "push") {
      if (opts.pushThrows) throw opts.pushThrows;
      if (opts.pushFails) {
        const { GitError } = await import("../../../src/git/run-git.js");
        throw new GitError("push exited 128: rejected", args, 128);
      }
      return "";
    }
    return "";
  };
  return { fn, calls };
}

function noopInstallSignals(_handlers: SignalHandlers): () => void {
  return () => {};
}

const COMMIT_LOG = "abc1234 first commit\ndef5678 second commit\n";

describe("prCommand", () => {
  test("happy path — drafts, pushes, calls gh, returns URL", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        diffStat: " 2 files changed",
      });
      const spawned: Array<readonly string[]> = [];
      const spawnFn: SpawnFn = async (argv) => {
        spawned.push(argv);
        return {
          stdout: "https://github.com/o/r/pull/42\n",
          stderr: "",
          exitCode: 0,
        };
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.url).toBe("https://github.com/o/r/pull/42");
      // Push happened.
      expect(calls.some((a) => a[0] === "push")).toBe(true);
      // gh was invoked with the drafted title/body.
      expect(spawned.length).toBe(1);
      const argv = spawned[0] ?? [];
      expect(argv[0]).toBe("gh");
      expect(argv.includes("--title")).toBe(true);
      expect(argv.includes(validOutput.title)).toBe(true);
      expect(argv.includes(validOutput.body)).toBe(true);
      expect(argv.includes("--base")).toBe(true);
      expect(argv.includes("main")).toBe(true);
      expect(argv.includes("--head")).toBe(true);
      // Branch is `evolving/<runId>`.
      expect(argv.includes("evolving/deadbeef")).toBe(true);
      // URL printed to stdout.
      expect(lines.join("\n")).toContain("https://github.com/o/r/pull/42");
    });
  });

  test("--dry-run prints title + body + gh argv; no push, no gh spawn", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({ commitLog: COMMIT_LOG });
      let spawnedCalls = 0;
      const spawnFn: SpawnFn = async () => {
        spawnedCalls++;
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          dryRun: true,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          // whichGh deliberately not stubbed — dry-run must skip the check.
          whichGh: () => null,
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok-dry-run");
      // No push, no gh.
      expect(calls.some((a) => a[0] === "push")).toBe(false);
      expect(spawnedCalls).toBe(0);
      // Title + body in printed output.
      const out = lines.join("\n");
      expect(out).toContain(validOutput.title);
      expect(out).toContain("Summary");
      expect(out).toContain("Would run:");
      expect(out).toContain("gh pr create");
    });
  });

  test("no commits in range → kind=no-commits, no push, no gh", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({ commitLog: "" });
      let spawnedCalls = 0;
      const spawnFn: SpawnFn = async () => {
        spawnedCalls++;
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("no-commits");
      expect(calls.some((a) => a[0] === "push")).toBe(false);
      expect(spawnedCalls).toBe(0);
      expect(lines.join("\n")).toMatch(/no commits/);
    });
  });

  test("gh missing on PATH → kind=gh-missing before any agent token is spent", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({ commitLog: COMMIT_LOG });
      let spawnedCalls = 0;
      const spawnFn: SpawnFn = async () => {
        spawnedCalls++;
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      // Track whether the runtime was invoked — a missing gh must short-
      // circuit BEFORE the agent runs (otherwise the user spends tokens on
      // a PR draft that can't be submitted).
      let runtimeCalls = 0;
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          runtimeCalls++;
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 100,
            durationMs: 10,
            status: "ok",
          };
        },
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn,
          whichGh: () => null,
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("gh-missing");
      expect(runtimeCalls).toBe(0);
      expect(calls.some((a) => a[0] === "push")).toBe(false);
      expect(spawnedCalls).toBe(0);
      expect(lines.join("\n")).toMatch(/gh.*not found/i);
    });
  });

  test("agent schema-fail (twice) → kind=agent-failed, no push", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () =>
            queueRuntime([{ output: "not json" }, { output: "still not json" }]),
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("agent-failed");
      expect(calls.some((a) => a[0] === "push")).toBe(false);
      expect(lines.join("\n")).toMatch(/agent emitted invalid output/);
    });
  });

  test("SIGINT during agent call → kind=aborted; runtime received aborted signal", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });

      // The fake runtime fires SIGINT mid-call by triggering the captured
      // signal handler from inside `runtime.run`, then returns `aborted`
      // (mirroring how a real adapter would observe `params.signal.aborted`
      // after its internal abort listener fired). This proves the
      // end-to-end plumbing: pr-command registers a SIGINT handler → that
      // handler aborts `prAbort` → `runPrWriter` passes the signal to the
      // runtime → the runtime sees `signal.aborted === true` and returns
      // `status: "aborted"` → pr-command surfaces it as `kind: "aborted"`.
      const observed: { signal: AbortSignal | null; sawAborted: boolean } = {
        signal: null,
        sawAborted: false,
      };
      let triggerSignal: ((signal: NodeJS.Signals) => Promise<unknown>) | null = null;
      const installSignals = (handlers: SignalHandlers): (() => void) => {
        triggerSignal = handlers.onSignal;
        return () => {};
      };
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          observed.signal = opts.signal ?? null;
          // Fire the SIGINT now — handler will abort the controller.
          if (triggerSignal) await triggerSignal("SIGINT");
          // After abort fires, our signal should be marked aborted.
          observed.sawAborted = opts.signal?.aborted === true;
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 0,
            status: "aborted",
          };
        },
      };

      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: installSignals,
        },
        io,
      );
      expect(r.kind).toBe("aborted");
      // Proves the runtime received the aborted signal — i.e. the adapter
      // would have killed its child via the signal listener. No orphan
      // `claude` process is left behind.
      expect(observed.sawAborted).toBe(true);
    });
  });

  test("ambiguous run (two runs, no selector) → kind=run-ambiguous", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd, "aaaa1111");
      seedRun(cwd, "bbbb2222");
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        const ids = r.runs.map((x) => x.runId).sort();
        expect(ids).toEqual(["aaaa1111", "bbbb2222"]);
      }
      const out = lines.join("\n");
      expect(out).toContain("aaaa1111");
      expect(out).toContain("bbbb2222");
    });
  });

  test("missing config → kind=config-error", async () => {
    await withTempDir(async (cwd) => {
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("config-error");
    });
  });

  test("run-not-found for an unknown runId", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      // Ensure there's at least one run so resolveRun doesn't fall through
      // to a different not-found path.
      seedRun(cwd, "aaaa1111");
      const { fn: runGitFn } = makeRunGitFn({});
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          run: "deadbeef",
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") expect(r.reason).toContain("deadbeef");
    });
  });

  test("push failure → kind=push-failed, no gh invocation", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG, pushFails: true });
      let spawnedCalls = 0;
      const spawnFn: SpawnFn = async () => {
        spawnedCalls++;
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("push-failed");
      expect(spawnedCalls).toBe(0);
      expect(lines.join("\n")).toMatch(/push failed/);
    });
  });

  test("gh failure → kind=gh-failed with exit code + stderr", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const spawnFn: SpawnFn = async (): Promise<SpawnResult> => ({
        stdout: "",
        stderr: "GraphQL: missing permission\n",
        exitCode: 1,
      });
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("gh-failed");
      if (r.kind === "gh-failed") {
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain("missing permission");
      }
      expect(lines.join("\n")).toMatch(/gh pr create exited 1/);
    });
  });

  test("git log throws GitError → kind=no-commits", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn } = makeRunGitFn({
        logThrows: new GitError("unknown revision main", ["log"], 128),
      });
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("no-commits");
      expect(lines.join("\n")).toMatch(/unknown revision/);
    });
  });

  test("keep entry in log is woven into the agent input (notes + diff stat)", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      const runId = "deadbeef";
      seedRun(cwd, runId);
      // Write a kept-cycle log entry with a commit hash matching the
      // first 7 chars of the git log line so the input composer decorates it.
      const logPath = join(cwd, ".evolving", "runs", runId, "log.jsonl");
      const keepEntryLine = JSON.stringify({
        cycle: 1,
        timestamp: "2026-05-19T00:00:00.000Z",
        status: "keep",
        duration_s: 30,
        tokens: { scout: 10, worker: 20, gatekeeper: 10 },
        commit: "abc1234deadbeef",
        task: "fix the parser",
        description: "added empty-input guard",
        learnings: "edge cases hide in nullable returns",
        diffStats: {
          codeFilesChanged: [],
          testFilesChanged: [],
          codeLinesAdded: 0,
          codeLinesRemoved: 0,
          testLinesAdded: 0,
          testLinesRemoved: 0,
          assertionsAdded: 0,
          assertionsRemoved: 0,
          testsDeleted: 0,
        },
      });
      // Also append a malformed line so the malformed-skip path fires.
      writeFileSync(logPath, `${keepEntryLine}\n{ not json\n`);

      const observed: { input?: string } = {};
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          observed.input = opts.input;
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 0,
            durationMs: 1,
            status: "ok",
          };
        },
      };
      const { fn: runGitFn } = makeRunGitFn({
        commitLog: "abc1234 fix parser\n",
        diffStat: " 1 file changed, 1 insertion(+)\n",
      });
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({ stdout: "https://x/y/pull/9\n", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // Agent input carries the keep-entry decoration + diff stats.
      expect(observed.input).toContain("task: fix the parser");
      expect(observed.input).toContain("description: added empty-input guard");
      expect(observed.input).toContain("learnings: edge cases");
      expect(observed.input).toContain("1 file changed");
      expect(observed.input).toContain("make the parser robust"); // goal
      // Malformed-skip surfaced to stdout.
      expect(lines.join("\n")).toMatch(/skipped 1 malformed/);
    });
  });

  test("agent runtime-fail surfaces as agent-failed with runtime status", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          return { output: "", tokensUsed: 0, durationMs: 1, status: "timeout" };
        },
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("agent-failed");
      expect(lines.join("\n")).toMatch(/agent runtime timeout/);
    });
  });

  test("diff-stat failure is tolerated; agent input has '(no diff)' fallback", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      // Custom runGit: log returns commits, diff throws GitError, push ok.
      const runGitFn = async (_cwd: string, args: readonly string[]): Promise<string> => {
        if (args[0] === "log") return COMMIT_LOG;
        if (args[0] === "diff") throw new GitError("diff failed", args, 1);
        return "";
      };
      const observed: { input?: string } = {};
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          observed.input = opts.input;
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 0,
            durationMs: 1,
            status: "ok",
          };
        },
      };
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({ stdout: "https://x/y/pull/3\n", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      expect(observed.input).toContain("(no diff)");
    });
  });

  test("defaultSpawnFn runs a real binary and captures stdout + exit code", async () => {
    // Exercise the production seam against a known-good binary so the
    // happy-path tests can stay fast + offline by injecting a fake spawnFn.
    // `/bin/echo` is on every POSIX system.
    const r = await defaultSpawnFn(["/bin/echo", "hello-from-default-spawn"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("hello-from-default-spawn");
  });

  test("defaultInstallSignalHandlers registers + removes listeners cleanly", () => {
    // Snapshot listener count, install, snapshot again, remove, ensure
    // we're back to the baseline. Proves the install+remove pair is
    // symmetric — no leaked listeners across CLI invocations.
    const before = process.listenerCount("SIGINT");
    const remove = defaultInstallSignalHandlers({
      onSignal: async () => ({ armFallback: false }),
    });
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    remove();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  test("--base overrides default 'main'", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn, calls } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const spawned: Array<readonly string[]> = [];
      const spawnFn: SpawnFn = async (argv) => {
        spawned.push(argv);
        return { stdout: "https://x/y/pull/1\n", stderr: "", exitCode: 0 };
      };
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          base: "develop",
          runtimeFactory: () => fakeRuntime(validOutput),
          runGitFn,
          spawnFn,
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // git log was scoped to `develop..evolving/deadbeef`.
      const logCall = calls.find((a) => a[0] === "log");
      expect(logCall).toBeDefined();
      expect(logCall?.includes("develop..evolving/deadbeef")).toBe(true);
      // gh argv carries --base develop.
      const argv = spawned[0] ?? [];
      const baseIdx = argv.indexOf("--base");
      expect(baseIdx).toBeGreaterThanOrEqual(0);
      expect(argv[baseIdx + 1]).toBe("develop");
    });
  });

  // The two `throw err` arms in `pr.ts`'s log / push catches are defensive
  // re-throws for non-GitError failures (e.g. a malformed runGit seam in a
  // test, or a corrupt git binary in the wild). They are minimal-necessary
  // guards rather than symptomatic patches, but they need explicit
  // coverage so per-file gates don't drift below 95% as the file evolves.
  test("non-GitError from runGit on log bubbles up (not swallowed as no-commits)", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const boom = new Error("unexpected ENOENT spawning git");
      const { fn: runGitFn } = makeRunGitFn({ logThrows: boom });
      const { io } = captureIO();
      await expect(
        prCommand(
          {
            cwd,
            runtimeFactory: () => fakeRuntime(validOutput),
            runGitFn,
            spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
            whichGh: () => "/usr/local/bin/gh",
            installSignalHandlers: noopInstallSignals,
          },
          io,
        ),
      ).rejects.toThrow(boom);
    });
  });

  test("non-GitError from runGit on push bubbles up (not swallowed as push-failed)", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const boom = new Error("unexpected ENOENT spawning git push");
      const { fn: runGitFn } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        pushThrows: boom,
      });
      const { io } = captureIO();
      await expect(
        prCommand(
          {
            cwd,
            runtimeFactory: () => fakeRuntime(validOutput),
            runGitFn,
            spawnFn: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
            whichGh: () => "/usr/local/bin/gh",
            installSignalHandlers: noopInstallSignals,
          },
          io,
        ),
      ).rejects.toThrow(boom);
    });
  });

  test("forwards runtime activity events to the io stream", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          opts.onActivity?.({ kind: "assistant-text", text: "drafting the title now" });
          opts.onActivity?.({
            kind: "tool-use",
            tool: "Bash",
            input: { command: "git log --oneline" },
          });
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 0,
            durationMs: 1,
            status: "ok",
          };
        },
      };
      const { io, lines } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({ stdout: "https://x/y/pull/9\n", stderr: "", exitCode: 0 }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("pr-writer (drafting PR");
      expect(out).toContain("drafting the title now");
      expect(out).toContain("Bash: git log --oneline");
    });
  });
});
