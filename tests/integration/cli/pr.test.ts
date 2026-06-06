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
import {
  defaultSpawnFn,
  prCommand,
  type SpawnFn,
  type SpawnResult,
  spawnBoundedProcess,
  startHeartbeat,
} from "../../../src/cli/pr.js";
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
    testing: { command: "bun test" },
    runtime: {
      backend: "claude-code",
      timeoutMinutes: 30,
      timeBudget: { scout: 1, worker: 2, gatekeeper: 1 },
    },
    safety: { maxCyclesWithoutProgress: 10, maxTokensPerCycle: 100000, maxTotalTokens: 1000000 },
    retrospect: { windowSize: 10 },
    metrics: {},
  };
  mkdirSync(join(cwd, ".evolving"), { recursive: true });
  writeFileSync(join(cwd, ".evolving/config.json"), JSON.stringify(cfg, null, 2));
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
 * Records every git invocation. Default behavior matches a clean rebase
 * path: `fetch` and `rebase origin/<base>` succeed with empty output;
 * `log` returns `commitLog` on every call; `diff --stat` returns
 * `diffStat`; `diff --name-only --diff-filter=U` returns `conflictFiles`
 * (defaulting to ""); `add`, `rebase --continue`, `rebase --abort`, and
 * `push` succeed silently. Per-command failures can be opted in.
 *
 * For tests that want different commit lists pre- vs. post-rebase (e.g.,
 * to exercise the count-mismatch path), pass `postRebaseCommitLog`; the
 * mock returns `commitLog` on the first `log` call and the post variant
 * on subsequent calls.
 */
function makeRunGitFn(opts: {
  commitLog?: string;
  postRebaseCommitLog?: string;
  diffStat?: string;
  conflictFiles?: string;
  pushFails?: boolean;
  logThrows?: Error;
  postLogThrows?: Error;
  pushThrows?: Error;
  fetchThrows?: Error;
  rebaseInitialThrows?: Error;
  /**
   * Optional per-call rebase outcomes, indexed by the count of `rebase
   * origin/<base>` + `rebase --continue` calls so far. Lets a test drive
   * a multi-step rebase loop: e.g. `[GitError(...), undefined]` makes the
   * first attempt conflict and the post-resolution `--continue` succeed.
   */
  rebaseSequence?: Array<Error | undefined>;
  addThrows?: Error;
}) {
  const calls: string[][] = [];
  let logCalls = 0;
  let rebaseCalls = 0;
  const fn = async (_cwd: string, args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === "fetch") {
      if (opts.fetchThrows) throw opts.fetchThrows;
      return "";
    }
    if (args[0] === "rebase") {
      if (args[1] === "--abort") return "";
      const isContinue = args[1] === "--continue";
      if (opts.rebaseSequence) {
        const err = opts.rebaseSequence[rebaseCalls];
        rebaseCalls++;
        if (err) throw err;
        return "";
      }
      rebaseCalls++;
      if (isContinue) return "";
      if (opts.rebaseInitialThrows) throw opts.rebaseInitialThrows;
      return "";
    }
    if (args[0] === "log") {
      logCalls++;
      if (logCalls === 1) {
        if (opts.logThrows) throw opts.logThrows;
        return opts.commitLog ?? "";
      }
      if (opts.postLogThrows) throw opts.postLogThrows;
      return opts.postRebaseCommitLog ?? opts.commitLog ?? "";
    }
    if (args[0] === "diff") {
      // `git diff --name-only --diff-filter=U` (listConflictFiles)
      if (args.includes("--name-only")) return opts.conflictFiles ?? "";
      // `git diff --stat <range>`
      return opts.diffStat ?? "";
    }
    if (args[0] === "add") {
      if (opts.addThrows) throw opts.addThrows;
      return "";
    }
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

  test("spawnBoundedProcess kills a slow child and returns exit 124 with a timeout stderr", async () => {
    // Drive the timeout branch with `/bin/sleep` and a small budget so we
    // don't burn the production 120 s on a regression test. SIGTERM should
    // close the process well before the 1 s grace period escalates to
    // SIGKILL; we still pass a short grace so a degenerate sleep
    // implementation cannot keep the test waiting.
    const start = Date.now();
    const r = await spawnBoundedProcess(["/bin/sleep", "5"], 50, 200);
    const elapsed = Date.now() - start;
    expect(r.exitCode).toBe(124);
    expect(r.stderr).toContain("timed out after 50ms");
    // Wall-clock proof the timeout actually fired — must finish well under
    // the 5 s sleep would otherwise take.
    expect(elapsed).toBeLessThan(2_000);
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

  test("fetch failure → kind=fetch-failed; no rebase or agent call", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        fetchThrows: new GitError(
          "fetch exited 128: network down",
          ["fetch", "origin", "main"],
          128,
        ),
      });
      let runtimeCalls = 0;
      const runtime: AgentRuntime = {
        async run() {
          runtimeCalls++;
          return { output: "", tokensUsed: 0, durationMs: 0, status: "ok" };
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
      expect(r.kind).toBe("fetch-failed");
      if (r.kind === "fetch-failed") expect(r.reason).toContain("network down");
      expect(runtimeCalls).toBe(0);
      // Rebase never attempted.
      expect(calls.find((a) => a[0] === "rebase")).toBeUndefined();
      expect(lines.join("\n")).toContain("fetch failed");
    });
  });

  test("rebase fails for non-conflict reason → kind=rebase-failed; no agent call", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        rebaseInitialThrows: new GitError(
          "rebase exited 128: unknown upstream",
          ["rebase", "origin/main"],
          128,
        ),
        // No conflict files reported → rebase failed for a non-conflict reason.
        conflictFiles: "",
      });
      let runtimeCalls = 0;
      const runtime: AgentRuntime = {
        async run() {
          runtimeCalls++;
          return { output: "", tokensUsed: 0, durationMs: 0, status: "ok" };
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
      expect(r.kind).toBe("rebase-failed");
      if (r.kind === "rebase-failed") expect(r.reason).toContain("unknown upstream");
      expect(runtimeCalls).toBe(0);
      // No `add` (no resolution attempted).
      expect(calls.find((a) => a[0] === "add")).toBeUndefined();
      expect(lines.join("\n")).toContain("rebase failed");
    });
  });

  test("conflict resolved cleanly → resolver called with worker role, --continue runs, ok", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      // Create the conflict-marked file in the worktree, then have the test
      // "agent" overwrite it during its run so findResidualMarkers sees a
      // clean file. We pre-stage the cleaned file rather than write the
      // raw conflict into a real file because the runtime is mocked.
      const worktreeDir = join(cwd, ".evolving", "worktrees", "deadbeef");
      mkdirSync(join(worktreeDir, "src"), { recursive: true });
      writeFileSync(join(worktreeDir, "src", "foo.ts"), "// resolved\n");

      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        rebaseSequence: [
          // First attempt: conflict.
          new GitError("rebase exited 1: conflict in src/foo.ts", ["rebase", "origin/main"], 1),
          // --continue after resolution succeeds.
          undefined,
        ],
      });

      // Two-phase runtime: first call (conflict-resolver, role: "worker"),
      // second call (pr-writer). The conflict-resolver returns "ok" with
      // empty text; the pr-writer returns the structured JSON.
      const seenRoles: string[] = [];
      let phase = 0;
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          seenRoles.push(opts.role ?? "<none>");
          phase++;
          if (phase === 1) {
            // Conflict-resolver
            return {
              output: "Merged both sides cleanly.",
              tokensUsed: 10,
              durationMs: 1,
              status: "ok",
            };
          }
          // PR-writer
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 10,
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
          spawnFn: async () => ({
            stdout: "https://github.com/o/r/pull/7\n",
            stderr: "",
            exitCode: 0,
          }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // Conflict-resolver used the Worker role's sandbox/tools (the runtime
      // saw `role: "worker"`); pr-writer ran second.
      expect(seenRoles).toEqual(["worker", "pr-writer"]);
      // The resolution loop staged the file and ran `rebase --continue`.
      expect(calls.some((a) => a[0] === "add" && a.includes("src/foo.ts"))).toBe(true);
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--continue")).toBe(true);
      // Push used --force-with-lease (rebase rewrote history).
      const pushCall = calls.find((a) => a[0] === "push");
      expect(pushCall).toBeDefined();
      expect(pushCall?.includes("--force-with-lease")).toBe(true);
      const joined = lines.join("\n");
      expect(joined).toContain("conflict-resolver (resolving 1 file(s))");
      // Phase markers for the rebase loop — the user must see which git
      // command owns each silence window (the original incident hung in
      // `rebase --continue` with no signal at all).
      expect(joined).toContain("→ git rebase origin/main");
      expect(joined).toContain("→ git rebase --continue");
    });
  });

  test("residual markers after agent → kind=rebase-failed; rebase --abort fires", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      // Write a file that STILL contains conflict markers after the (mocked)
      // agent "runs" — i.e. the agent didn't clean up.
      const worktreeDir = join(cwd, ".evolving", "worktrees", "deadbeef");
      mkdirSync(join(worktreeDir, "src"), { recursive: true });
      writeFileSync(
        join(worktreeDir, "src", "foo.ts"),
        "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> abc1234\n",
      );

      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        rebaseSequence: [new GitError("rebase exited 1: conflict", ["rebase", "origin/main"], 1)],
      });
      const runtime: AgentRuntime = {
        async run() {
          return { output: "done", tokensUsed: 0, durationMs: 0, status: "ok" };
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
      expect(r.kind).toBe("rebase-failed");
      if (r.kind === "rebase-failed") {
        expect(r.reason).toContain("conflict markers still present");
        expect(r.reason).toContain("src/foo.ts");
      }
      // Cleanup ran: `git rebase --abort`.
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--abort")).toBe(true);
      // No push attempted.
      expect(calls.find((a) => a[0] === "push")).toBeUndefined();
      expect(lines.join("\n")).toContain("conflict markers still present");
    });
  });

  test("conflict-resolver runtime fails → kind=rebase-failed; cleanup runs", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        rebaseSequence: [new GitError("rebase exited 1: conflict", ["rebase", "origin/main"], 1)],
      });
      const runtime: AgentRuntime = {
        async run(): Promise<AgentResult> {
          return { output: "", tokensUsed: 0, durationMs: 0, status: "timeout" };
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
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("rebase-failed");
      if (r.kind === "rebase-failed") expect(r.reason).toContain("conflict-resolver agent timeout");
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--abort")).toBe(true);
    });
  });

  test("SIGINT during conflict-resolver → kind=aborted; rebase --abort fires", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        rebaseSequence: [new GitError("rebase exited 1: conflict", ["rebase", "origin/main"], 1)],
      });
      let triggerSignal: ((signal: NodeJS.Signals) => Promise<unknown>) | null = null;
      const installSignals = (handlers: SignalHandlers): (() => void) => {
        triggerSignal = handlers.onSignal;
        return () => {};
      };
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          if (triggerSignal) await triggerSignal("SIGINT");
          return {
            output: "",
            tokensUsed: 0,
            durationMs: 0,
            status: opts.signal?.aborted ? "aborted" : "ok",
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
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--abort")).toBe(true);
      // No PR-writer invocation, no push.
      expect(calls.find((a) => a[0] === "push")).toBeUndefined();
    });
  });

  test("git add fails after resolution → kind=rebase-failed", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const worktreeDir = join(cwd, ".evolving", "worktrees", "deadbeef");
      mkdirSync(join(worktreeDir, "src"), { recursive: true });
      writeFileSync(join(worktreeDir, "src", "foo.ts"), "// clean\n");
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        rebaseSequence: [new GitError("rebase exited 1: conflict", ["rebase", "origin/main"], 1)],
        addThrows: new GitError("add exited 1: index locked", ["add"], 1),
      });
      const runtime: AgentRuntime = {
        async run() {
          return { output: "done", tokensUsed: 0, durationMs: 0, status: "ok" };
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
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("rebase-failed");
      if (r.kind === "rebase-failed") expect(r.reason).toContain("git add failed");
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--abort")).toBe(true);
    });
  });

  test("iteration cap exceeded → kind=rebase-failed; rebase --abort fires", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      // Pre-create the conflict file with markers; the mock "agent" never
      // touches it, so every iteration finds residual markers and… wait —
      // residual-marker detection exits with `rebase-failed` on the first
      // iteration, not the iteration cap. To hit the cap, the agent must
      // pass the residual-marker check every time but `--continue` must
      // surface a fresh conflict every time. We use a `rebaseSequence`
      // that throws GitError every call (initial + each --continue), and
      // pre-clean the file so the residual check passes.
      const worktreeDir = join(cwd, ".evolving", "worktrees", "deadbeef");
      mkdirSync(join(worktreeDir, "src"), { recursive: true });
      writeFileSync(join(worktreeDir, "src", "foo.ts"), "// clean\n");
      const { GitError } = await import("../../../src/git/run-git.js");
      const conflict = new GitError("rebase exited 1: conflict", ["rebase"], 1);
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        // 11 GitErrors → 10 iterations all conflict → cap exceeded.
        rebaseSequence: Array(11).fill(conflict),
      });
      const runtime: AgentRuntime = {
        async run() {
          return { output: "done", tokensUsed: 0, durationMs: 0, status: "ok" };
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
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("rebase-failed");
      if (r.kind === "rebase-failed") {
        expect(r.reason).toContain("did not complete after 10");
      }
      expect(calls.some((a) => a[0] === "rebase" && a[1] === "--abort")).toBe(true);
    });
  });

  test("multi-iteration rebase: two conflicts in sequence resolve cleanly", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const worktreeDir = join(cwd, ".evolving", "worktrees", "deadbeef");
      mkdirSync(join(worktreeDir, "src"), { recursive: true });
      writeFileSync(join(worktreeDir, "src", "foo.ts"), "// clean\n");
      const { GitError } = await import("../../../src/git/run-git.js");
      const conflict = new GitError("rebase exited 1: conflict", ["rebase"], 1);
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/foo.ts\n",
        // Initial rebase conflicts; --continue conflicts again; second
        // --continue succeeds. Exercises the `firstAttempt = false` /
        // `--continue` codepath plus a feedback loop into the resolver.
        rebaseSequence: [conflict, conflict, undefined],
      });
      const seenRoles: string[] = [];
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          seenRoles.push(opts.role ?? "<none>");
          if (opts.role === "pr-writer") {
            return {
              output: JSON.stringify(validOutput),
              tokensUsed: 0,
              durationMs: 0,
              status: "ok",
            };
          }
          return { output: "merged", tokensUsed: 0, durationMs: 0, status: "ok" };
        },
      };
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({
            stdout: "https://github.com/o/r/pull/9\n",
            stderr: "",
            exitCode: 0,
          }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // Two conflict-resolver invocations precede the pr-writer.
      expect(seenRoles).toEqual(["worker", "worker", "pr-writer"]);
      // `rebase --continue` was called twice (second was the clean one).
      const continues = calls.filter((a) => a[0] === "rebase" && a[1] === "--continue");
      expect(continues.length).toBe(2);
    });
  });

  test("findResidualMarkers tolerates ENOENT (agent deleted the file)", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      // The conflict file is NEVER created on disk; findResidualMarkers
      // should treat ENOENT as "no markers" (accept the deletion as
      // resolution) and let the rebase continue cleanly.
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn, calls } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        conflictFiles: "src/deleted.ts\n",
        rebaseSequence: [new GitError("rebase exited 1: conflict", ["rebase"], 1), undefined],
      });
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          if (opts.role === "pr-writer") {
            return {
              output: JSON.stringify(validOutput),
              tokensUsed: 0,
              durationMs: 0,
              status: "ok",
            };
          }
          return { output: "deleted", tokensUsed: 0, durationMs: 0, status: "ok" };
        },
      };
      const { io } = captureIO();
      const r = await prCommand(
        {
          cwd,
          runtimeFactory: () => runtime,
          runGitFn,
          spawnFn: async () => ({
            stdout: "https://github.com/o/r/pull/5\n",
            stderr: "",
            exitCode: 0,
          }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // The (absent) file was still staged via `git add` — the
      // orchestrator doesn't second-guess deletion as a resolution choice.
      expect(calls.some((a) => a[0] === "add" && a.includes("src/deleted.ts"))).toBe(true);
    });
  });

  test("signal aborted mid-rebase-throw → kind=aborted; rebase --abort fires", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      // The signal handler fires when `rebaseWithConflictResolution`
      // attempts the initial rebase. The mock throws AFTER aborting the
      // signal so the orchestrator catches `signal.aborted` on the
      // post-throw check.
      let triggerSignal: ((signal: NodeJS.Signals) => Promise<unknown>) | null = null;
      const installSignals = (handlers: SignalHandlers): (() => void) => {
        triggerSignal = handlers.onSignal;
        return () => {};
      };
      let rebaseCalled = false;
      const runGitFn = async (_cwd: string, args: readonly string[]): Promise<string> => {
        if (args[0] === "log") return COMMIT_LOG;
        if (args[0] === "fetch") return "";
        if (args[0] === "rebase" && args[1] !== "--abort" && !rebaseCalled) {
          rebaseCalled = true;
          // Abort the signal mid-rebase, then throw a conflict-shaped GitError.
          if (triggerSignal) await triggerSignal("SIGINT");
          throw new GitError("rebase exited 1: conflict", args, 1);
        }
        return "";
      };
      const runtime: AgentRuntime = {
        async run() {
          // Should never be reached — abort fires before the resolver call.
          return { output: "", tokensUsed: 0, durationMs: 0, status: "ok" };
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
    });
  });

  test("post-rebase commit list empty → kind=no-commits", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { fn: runGitFn } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        // After rebase, the run branch is fully contained in origin/<base>.
        postRebaseCommitLog: "",
      });
      const runtime: AgentRuntime = {
        async run() {
          return { output: "", tokensUsed: 0, durationMs: 0, status: "ok" };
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
      expect(r.kind).toBe("no-commits");
      if (r.kind === "no-commits") expect(r.reason).toContain("after rebase");
      expect(lines.join("\n")).toContain("after rebase");
    });
  });

  test("post-rebase git log throws → kind=no-commits with git error", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const { GitError } = await import("../../../src/git/run-git.js");
      const { fn: runGitFn } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        postLogThrows: new GitError("log exited 128: bad ref", ["log"], 128),
      });
      const runtime: AgentRuntime = {
        async run() {
          return { output: "", tokensUsed: 0, durationMs: 0, status: "ok" };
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
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("no-commits");
      if (r.kind === "no-commits") expect(r.reason).toContain("bad ref");
    });
  });

  test("count mismatch pre/post rebase → keep map empty, PR drafted without notes", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      // Seed a keep log entry for "abc1234" — would normally enrich the PR.
      const logPath = join(cwd, ".evolving", "runs", "deadbeef", "log.jsonl");
      const keepEntry = {
        ts: "2026-05-20T00:00:00Z",
        run: "deadbeef",
        cycle: 1,
        status: "keep",
        commit: "abc1234567",
        task: "task description",
        description: "Worker note",
        successCriteria: "X passes",
        scopeJustification: "single session",
        diffStats: { filesChanged: 1, insertions: 5, deletions: 1 },
        learnings: "learned something",
        confusions: {},
        durationMs: 1,
        scoutDurationMs: 1,
        workerDurationMs: 1,
        gatekeeperDurationMs: 1,
        tokensUsed: 1,
        scoutTokens: 1,
        workerTokens: 1,
        gatekeeperTokens: 1,
        simplification: false,
      };
      writeFileSync(logPath, `${JSON.stringify(keepEntry)}\n`);
      // Pre-rebase: 2 commits. Post-rebase: 1 commit (one was elided as
      // already-applied upstream). Counts differ → enrichment skipped.
      const { fn: runGitFn } = makeRunGitFn({
        commitLog: COMMIT_LOG,
        postRebaseCommitLog: "abc1234 only one\n",
      });
      let capturedInput = "";
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions): Promise<AgentResult> {
          if (opts.role === "pr-writer") {
            capturedInput = opts.input;
          }
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 0,
            durationMs: 0,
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
          spawnFn: async () => ({
            stdout: "https://x/y/pull/1\n",
            stderr: "",
            exitCode: 0,
          }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      // The Worker note was NOT attached — counts diverged.
      expect(capturedInput).not.toContain("Worker note");
      expect(capturedInput).not.toContain("task description");
    });
  });

  test("heartbeat fires after idle threshold and ignores invisible events", async () => {
    const captured: string[] = [];
    const io = { print: (l: string) => captured.push(l) };
    // 30ms idle, 5ms poll — keeps the test fast.
    const heartbeat = startHeartbeat(io, undefined, 30, 5);
    try {
      // Empty assistant-text → `formatActivityLine` returns "" → MUST NOT
      // bump the idle clock. If the bug regresses (the wrapper bumps on
      // every event regardless of visibility), the heartbeat won't fire
      // within the test's wait window and the assertion below fails.
      const invisibleTick = setInterval(() => {
        heartbeat.onActivity({ kind: "assistant-text", text: "  \n  " });
      }, 5);
      await new Promise((r) => setTimeout(r, 80));
      clearInterval(invisibleTick);
    } finally {
      heartbeat.stop();
    }
    const heartbeats = captured.filter((l) => l.includes("still working"));
    expect(heartbeats.length).toBeGreaterThan(0);
    // Invisible events MUST NOT have printed visible lines.
    const visible = captured.filter((l) => !l.includes("still working"));
    expect(visible).toEqual([]);
  });

  test("heartbeat suppressed by visible events; resumes after they stop", async () => {
    const captured: string[] = [];
    const io = { print: (l: string) => captured.push(l) };
    const heartbeat = startHeartbeat(io, undefined, 50, 5);
    try {
      // Stream a visible event every ~10ms for 80ms — no heartbeat should
      // fire because lastVisible keeps bumping inside the 50ms threshold.
      const visibleTicker = setInterval(() => {
        heartbeat.onActivity({ kind: "assistant-text", text: "still talking" });
      }, 10);
      await new Promise((r) => setTimeout(r, 80));
      clearInterval(visibleTicker);
      const visibleOnly = captured.filter((l) => l.includes("still talking"));
      const heartbeatsDuring = captured.filter((l) => l.includes("still working"));
      expect(visibleOnly.length).toBeGreaterThan(0);
      expect(heartbeatsDuring).toEqual([]);
      // Now go silent — heartbeat MUST fire within the next ~80ms.
      const beforeSilent = captured.length;
      await new Promise((r) => setTimeout(r, 80));
      const heartbeatsAfter = captured
        .slice(beforeSilent)
        .filter((l) => l.includes("still working"));
      expect(heartbeatsAfter.length).toBeGreaterThan(0);
    } finally {
      heartbeat.stop();
    }
  });

  test("malformed log lines surface a warning to stdout", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      seedRun(cwd);
      const logPath = join(cwd, ".evolving", "runs", "deadbeef", "log.jsonl");
      writeFileSync(logPath, "this is not json\n");
      const { fn: runGitFn } = makeRunGitFn({ commitLog: COMMIT_LOG });
      const runtime: AgentRuntime = {
        async run() {
          return {
            output: JSON.stringify(validOutput),
            tokensUsed: 0,
            durationMs: 0,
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
          spawnFn: async () => ({
            stdout: "https://x/y/pull/1\n",
            stderr: "",
            exitCode: 0,
          }),
          whichGh: () => "/usr/local/bin/gh",
          installSignalHandlers: noopInstallSignals,
        },
        io,
      );
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toMatch(/skipped \d+ malformed log line/);
    });
  });
});
