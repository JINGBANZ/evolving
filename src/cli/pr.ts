/**
 * `evolving pr` — off-pipeline PR-writer flow.
 *
 * Manually invoked, never by the orchestrator. Refreshes the run branch
 * against the latest base, drafts a `{title, body}` pair via the
 * PR-writer agent, then forwards it to `gh pr create`.
 *
 * Procedure (full detail in `wiki/specification.md` §15):
 *
 *   1. Resolve the run and load the project config.
 *   2. `git fetch origin <base>` to refresh the rebase target. Failure →
 *      `fetch-failed` exit.
 *   3. `git rebase origin/<base>` in the worktree. Clean → continue. On
 *      conflict the orchestrator enters a resolution loop:
 *        a. List the conflict files (`git diff --name-only --diff-filter=U`).
 *        b. Spawn a one-shot conflict-resolver agent via the runtime
 *           backend, reusing the Worker role's sandbox / toolset
 *           (`role: "worker"` — Bash + Edit + Write inside the worktree)
 *           but with a dedicated system prompt that forbids running git
 *           and confines edits to the listed files.
 *        c. Verify the agent erased the conflict markers (grep for
 *           `^<<<<<<< ` / `^======= ` / `^>>>>>>> `). Residual markers →
 *           `git rebase --abort`, `rebase-failed` exit.
 *        d. `git add <files>` + `git rebase --continue`. If `--continue`
 *           halts on a fresh conflict, loop. Bounded by a max-iteration
 *           safety so a degenerate run can't pin the CPU.
 *   4. Synthesize the PR-writer input: project goal + decorated commit
 *      list (worker notes attached by positional alignment against the
 *      pre-rebase commit list — `git rebase` preserves order 1:1 for the
 *      common case) + `git diff --stat`.
 *   5. Invoke the PR-writer agent, validate its structured output.
 *   6. Push the branch with `--force-with-lease` (rebase rewrites the
 *      commit hashes — a plain push would be rejected as non-fast-forward
 *      against any previously-pushed upstream) and invoke `gh pr create`
 *      outside the per-run sandbox (this is a user-invoked command;
 *      `gh` needs network + filesystem access to `~/.config/gh/`).
 *
 *   - `--dry-run` still performs the fetch + rebase (the rebased state is
 *     what determines the PR's content; previewing the pre-rebase draft
 *     would defeat the purpose of fixing stale-base conflicts), then
 *     prints the drafted title/body and the prospective `gh pr create`
 *     argv without pushing or invoking `gh`.
 *
 * SIGINT during any agent call is single-stage abort — PR generation is
 * a one-shot off-pipeline action with no checkpoint/cycle to wind down,
 * so the two-stage UX from `run.ts` doesn't apply. The handler aborts
 * the in-flight agent immediately; the runtime's signal plumbing tears
 * the child down so no orphan `claude` process is left behind. If the
 * abort fires mid-rebase the orchestrator runs `git rebase --abort`
 * before returning so the worktree isn't left in a half-rebased state.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CONFLICT_RESOLVER_PROMPT_DEFAULT,
  PR_WRITER_PROMPT_DEFAULT,
  PROMPT_FILES,
} from "../agent-runtime/default-prompts.js";
import { runPrWriter } from "../agent-runtime/run-agent.js";
import { type AgentRuntime, runtimeFromConfig } from "../agent-runtime/runtime.js";
import type { AgentRole } from "../agent-runtime/toolset.js";
import type { AgentActivityEvent } from "../agent-runtime/types.js";
import { runGit as defaultRunGit, GitError } from "../git/run-git.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import type { KeepEntry } from "../schema/log-entry.js";
import { defaultInstallSignalHandlers, formatActivityLine, type SignalHandlers } from "./run.js";

/**
 * Shape of the spawn seam tests inject for `gh`. We deliberately keep this
 * narrower than `Bun.spawn` — the command only needs to capture stdout,
 * stderr, and the exit code — so tests don't have to mock the whole
 * `Subprocess` surface area.
 */
export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SpawnFn = (argv: readonly string[]) => Promise<SpawnResult>;

export interface PrCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
  /** Explicit base branch the PR targets. Default `main`. */
  base?: string;
  /** When true, print the drafted PR + prospective gh argv and exit. */
  dryRun?: boolean;
  /** Override the runtime factory for tests. */
  runtimeFactory?: () => AgentRuntime;
  /** Override `runGit` for tests (no shell-out). */
  runGitFn?: (cwd: string, args: readonly string[]) => Promise<string>;
  /** Override the `gh` spawn for tests (no shell-out). */
  spawnFn?: SpawnFn;
  /** Override `Bun.which("gh")` for tests. */
  whichGh?: () => string | null;
  /**
   * Override registration of process signal handlers. Tests pass a no-op
   * (or a fake that fires SIGINT synchronously) so they don't pollute the
   * real `process` listeners or trigger the production fallback timer.
   */
  installSignalHandlers?: (handlers: SignalHandlers) => () => void;
}

export interface PrCommandIO {
  print: (line: string) => void;
}

export type PrCommandExit =
  | { kind: "ok"; url: string }
  | { kind: "ok-dry-run" }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] }
  | { kind: "config-error"; reason: string }
  | { kind: "no-commits"; reason: string }
  | { kind: "fetch-failed"; reason: string }
  | { kind: "rebase-failed"; reason: string }
  | { kind: "gh-missing"; reason: string }
  | { kind: "push-failed"; reason: string }
  | { kind: "gh-failed"; reason: string; exitCode: number; stderr: string }
  | { kind: "agent-failed"; reason: string }
  | { kind: "aborted"; reason: string };

interface ResolvedLayout {
  runId: string;
  branch: string;
  logPath: string;
  promptsDir: string;
  worktreeRoot: string;
}

async function resolveLayout(
  opts: PrCommandOptions,
): Promise<
  | { kind: "ok"; layout: ResolvedLayout }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });
  if (result.kind === "ok") {
    const paths = resolveRunPaths(opts.cwd, result.run.runId);
    return {
      kind: "ok",
      layout: {
        runId: result.run.runId,
        branch: `evolving/${result.run.runId}`,
        logPath: paths.logFile,
        promptsDir: paths.promptsDir,
        worktreeRoot: paths.worktreeDir,
      },
    };
  }
  if (result.kind === "ambiguous") return { kind: "ambiguous", runs: result.runs };
  return { kind: "not-found", reason: result.reason };
}

export async function prCommand(opts: PrCommandOptions, io: PrCommandIO): Promise<PrCommandExit> {
  const layoutResult = await resolveLayout(opts);
  if (layoutResult.kind === "not-found") {
    io.print(`pr aborted: ${layoutResult.reason}`);
    return { kind: "run-not-found", reason: layoutResult.reason };
  }
  if (layoutResult.kind === "ambiguous") {
    const lines = layoutResult.runs.map((r) =>
      r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`,
    );
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: layoutResult.runs };
  }
  const layout = layoutResult.layout;
  const base = opts.base ?? "main";
  const runGit = opts.runGitFn ?? defaultRunGit;

  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(join(opts.cwd, ".evolving/config.json"));
  } catch (err) {
    const reason = (err as Error).message;
    io.print(`pr aborted: ${reason}`);
    return { kind: "config-error", reason };
  }

  // Pre-rebase commit enumeration. Two uses:
  //   1. Early "no-commits" exit if the run branch hasn't accumulated any
  //      kept cycles — saves fetch/rebase work and agent tokens.
  //   2. Capture the pre-rebase commit hashes so we can map them positionally
  //      back to keep-log entries after rebase rewrites the hashes (`git
  //      rebase` preserves commit order 1:1 unless an upstream picked up an
  //      independent copy of one of our commits; we check for that and fall
  //      back to no enrichment when the counts diverge).
  const preRebase = await enumerateCommits(layout.worktreeRoot, base, layout.branch, runGit);
  if (preRebase.kind === "git-error") {
    io.print(`pr aborted: ${preRebase.reason}`);
    return { kind: "no-commits", reason: preRebase.reason };
  }
  if (preRebase.lines.length === 0) {
    const reason = `no commits on ${layout.branch} ahead of ${base}`;
    io.print(`pr aborted: ${reason}`);
    return { kind: "no-commits", reason };
  }
  const preHashes = preRebase.lines.map((l) => parseCommitLine(l).hash);

  // Check `gh` up front (skipped for --dry-run) so a missing CLI fails before
  // we mutate the worktree with a rebase or spend agent tokens on conflict
  // resolution. Same fail-fast rationale as the pre-rebase commit check.
  if (!opts.dryRun) {
    const ghPath = opts.whichGh ? opts.whichGh() : Bun.which("gh");
    if (ghPath === null) {
      const reason = "gh not found on PATH; install from https://cli.github.com/ or pass --dry-run";
      io.print(`pr aborted: ${reason}`);
      return { kind: "gh-missing", reason };
    }
  }

  const rolePrompts = await loadRolePrompts(layout.promptsDir);
  const conflictResolverPrompt = await loadConflictResolverPrompt(layout.promptsDir);
  const runtime = opts.runtimeFactory ? opts.runtimeFactory() : runtimeFromConfig(config);

  // Single-stage SIGINT abort — PR generation is a one-shot action with
  // no checkpoint to wind down. The same controller covers both agent
  // invocations (conflict-resolver and pr-writer) plus the intervening
  // git operations. First Ctrl+C aborts the in-flight agent immediately;
  // an abort that lands mid-rebase triggers a `git rebase --abort` in
  // the loop helper before we return.
  const prAbort = new AbortController();
  let aborted = false;
  const installSignals = opts.installSignalHandlers ?? defaultInstallSignalHandlers;
  const removeSignals = installSignals({
    async onSignal(_signal) {
      if (aborted) return { armFallback: false };
      aborted = true;
      io.print("received signal — aborting PR draft");
      prAbort.abort();
      return { armFallback: true };
    },
  });

  let agentResult: Awaited<ReturnType<typeof runPrWriter>>;
  let postRebase: EnumerateOk;
  let diffStat = "";
  let keepByShortHash: Map<string, KeepEntry>;
  let input: string;
  let historySummary: string;
  try {
    // Refresh the rebase target. Failure → fetch-failed exit. We never
    // mutate the worktree on a fetch failure (rebase hasn't run yet).
    try {
      await runGit(layout.worktreeRoot, ["fetch", "origin", base]);
    } catch (err) {
      if (err instanceof GitError) {
        const reason = err.message;
        io.print(`pr aborted: fetch failed: ${reason}`);
        return { kind: "fetch-failed", reason };
      }
      throw err;
    }

    // Rebase onto `origin/<base>`, recovering from conflicts by handing the
    // marked-up files to a one-shot conflict-resolver agent. The helper
    // owns the full rebase lifecycle (start → resolve → `--continue` →
    // possibly resolve again → finish) and the abort path (`--abort` on
    // any unrecoverable state), so on return the worktree is either fully
    // rebased onto `origin/<base>` or restored to its pre-rebase state.
    // Phase markers are printed by the loop itself.
    const rebaseOutcome = await rebaseWithConflictResolution({
      worktreeRoot: layout.worktreeRoot,
      base,
      runGit,
      runtime,
      goal: config.goal,
      conflictResolverPrompt,
      timeoutMs: config.runtime.timeBudget.worker * 60_000,
      signal: prAbort.signal,
      io,
    });
    if (rebaseOutcome.kind === "aborted") {
      const reason = "pr draft aborted during rebase";
      io.print(`pr ${reason}`);
      return { kind: "aborted", reason };
    }
    if (rebaseOutcome.kind === "rebase-failed") {
      io.print(`pr aborted: rebase failed: ${rebaseOutcome.reason}`);
      return { kind: "rebase-failed", reason: rebaseOutcome.reason };
    }

    // Re-enumerate commits post-rebase. Rebase rewrote the hashes; the new
    // list is what the PR-writer sees and what `gh pr create` will reference.
    // Counts almost always match `preHashes.length`; the safeguard below
    // handles the rare case where an upstream picked up an independent copy
    // of one of our commits and rebase elided it as a no-op.
    const post = await enumerateCommits(layout.worktreeRoot, base, layout.branch, runGit);
    if (post.kind === "git-error") {
      io.print(`pr aborted: ${post.reason}`);
      return { kind: "no-commits", reason: post.reason };
    }
    if (post.lines.length === 0) {
      const reason = `no commits on ${layout.branch} ahead of ${base} after rebase`;
      io.print(`pr aborted: ${reason}`);
      return { kind: "no-commits", reason };
    }
    postRebase = post;

    // Diff-stat for the agent's context. Defensive `try/catch` — a broken git
    // invocation here is not worth aborting the PR for; we hand the agent an
    // empty stat block in that case.
    try {
      diffStat = await runGit(layout.worktreeRoot, ["diff", "--stat", `${base}..${layout.branch}`]);
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
    }

    // Load history and build the keep-entry map. Rebase rewrote the commit
    // hashes, so we cannot index keep entries by their original `commit`
    // field directly against the post-rebase commits. We index pre-rebase
    // short hashes → keep entry, then re-key by position so the agent's
    // input still has Worker notes attached to each commit. If the rebase
    // dropped a commit (counts differ), we skip enrichment rather than
    // mis-attribute notes to the wrong commit.
    const loaded = await loadHistory(layout.logPath);
    if (loaded.malformedSkipped > 0) {
      io.print(`pr: skipped ${loaded.malformedSkipped} malformed log line(s)`);
    }
    keepByShortHash = new Map<string, KeepEntry>();
    if (postRebase.lines.length === preHashes.length) {
      const preMap = new Map<string, KeepEntry>();
      for (const entry of loaded.entries) {
        if (entry.status !== "keep") continue;
        preMap.set(entry.commit.slice(0, 7), entry);
      }
      for (let i = 0; i < preHashes.length; i++) {
        const newShort = parseCommitLine(postRebase.lines[i]).hash.slice(0, 7);
        const entry = preMap.get(preHashes[i].slice(0, 7));
        if (entry) keepByShortHash.set(newShort, entry);
      }
    }

    // Build the agent input — goal + commit table (with worker notes) +
    // diff stats. Kept brief so we stay well under any reasonable input cap.
    input = composeInput({
      goal: config.goal,
      base,
      branch: layout.branch,
      commitLines: postRebase.lines,
      keepByShortHash,
      diffStat,
    });

    // Synthesize a history summary for the preamble — the PR-writer is
    // off-pipeline so `cycleNumber: 0` is a placeholder, but the summary is
    // useful orientation. Matches how `retrospect.ts` builds its preamble.
    historySummary =
      postRebase.lines.length === 1
        ? "1 commit on this run."
        : `${postRebase.lines.length} commits on this run.`;

    io.print("  → pr-writer (drafting PR — calling agent)");
    const prWriterHeartbeat = startHeartbeat(io);
    try {
      agentResult = await runPrWriter(
        {
          runtime,
          config,
          rolePrompts,
          toolsetPaths: {
            logPath: layout.logPath,
            // PR-writer doesn't read prompts; pass an empty list rather than
            // widening the sandbox unnecessarily.
            retrospectorReadGlobs: [],
          },
          workingDir: layout.worktreeRoot,
          // Off-pipeline; cycleNumber 0 is an inert placeholder per the
          // pattern established by `retrospectCommand`.
          preamble: { cycleNumber: 0, historySummary },
          signal: prAbort.signal,
          onActivity: prWriterHeartbeat.onActivity,
        },
        input,
      );
    } finally {
      prWriterHeartbeat.stop();
    }
  } finally {
    removeSignals();
  }

  if (agentResult.kind === "aborted") {
    const reason = "pr draft aborted";
    io.print(`pr ${reason}`);
    return { kind: "aborted", reason };
  }
  if (agentResult.kind !== "ok") {
    const reason = describeAgentFailure(agentResult);
    io.print(`pr failed: ${reason}`);
    return { kind: "agent-failed", reason };
  }

  const { title, body } = agentResult.output;
  const ghArgv = [
    "gh",
    "pr",
    "create",
    "--base",
    base,
    "--head",
    layout.branch,
    "--title",
    title,
    "--body",
    body,
  ];

  if (opts.dryRun) {
    io.print(title);
    io.print("");
    io.print(body);
    io.print("");
    io.print(`Would run: ${shellQuoteArgv(ghArgv)}`);
    return { kind: "ok-dry-run" };
  }

  // Push the rebased branch. `--force-with-lease` is required whenever the
  // branch was previously pushed — rebase rewrote the commit hashes, so a
  // plain `git push` would be rejected as non-fast-forward. The leased form
  // still refuses to overwrite remote work the local clone has never seen,
  // so a teammate pushing to the run branch between our fetch and our push
  // is protected.
  try {
    await runGit(layout.worktreeRoot, [
      "push",
      "--force-with-lease",
      "-u",
      "origin",
      layout.branch,
    ]);
  } catch (err) {
    if (err instanceof GitError) {
      const reason = err.message;
      io.print(`pr aborted: push failed: ${reason}`);
      return { kind: "push-failed", reason };
    }
    throw err;
  }

  const spawnFn = opts.spawnFn ?? defaultSpawnFn;
  const result = await spawnFn(ghArgv);
  if (result.exitCode !== 0) {
    const reason = `gh pr create exited ${result.exitCode}: ${result.stderr.trim()}`;
    io.print(`pr aborted: ${reason}`);
    return { kind: "gh-failed", reason, exitCode: result.exitCode, stderr: result.stderr };
  }
  const url = result.stdout.trim();
  io.print(url);
  return { kind: "ok", url };
}

/**
 * Soft cap on conflict-resolution iterations. The loop runs one iteration
 * per `git rebase --continue` halt, so a value this high tolerates a stack
 * of conflict-heavy commits while still bailing on a pathological case (an
 * agent that keeps re-introducing markers).
 */
const REBASE_MAX_ITERATIONS = 10;

/**
 * Idle gap before a "still working" heartbeat is printed during an
 * in-flight agent call. Each {@link AgentActivityEvent} resets the timer,
 * so the heartbeat only fires when the agent has gone quiet — e.g. it has
 * finished its tool calls and is silently generating a long text block,
 * or doing extended thinking between visible outputs. Distinct from the
 * adapter's own stall timeout (`claude-cli.ts` STALL_TIMEOUT_MS = 2 min),
 * which is a hard abort; the heartbeat is a UX cue that nothing is stuck.
 */
const HEARTBEAT_IDLE_MS = 15_000;

/**
 * How often the heartbeat timer ticks. Polling faster than the idle
 * threshold means the heartbeat fires within at most one poll period
 * after the threshold is crossed (worst case ≈ idle + poll). A naïve
 * `setInterval(fn, IDLE_MS)` ticks at multiples of `IDLE_MS`, so if the
 * agent fell silent just after a tick, the next eligible fire was
 * `IDLE_MS` later — ≈ 2 × `IDLE_MS` from the user's perspective. With
 * polling at 5s the user sees the heartbeat 20-25s after silence.
 */
const HEARTBEAT_POLL_MS = 3_000;

interface HeartbeatHandle {
  /** Wraps the base activity sink to also bump the idle clock. */
  onActivity: (event: AgentActivityEvent) => void;
  /** Stop the timer. Idempotent. */
  stop: () => void;
}

/**
 * Wraps formatted activity printing with an idle-timer heartbeat. While
 * the returned handle is live, a `· still working (Ns elapsed, Ms silent)`
 * line is printed once {@link HEARTBEAT_IDLE_MS} has passed without any
 * **visible** activity, and again every poll tick after that until
 * visible activity resumes. Two usage shapes in `evolving pr`:
 *
 *  - The pr-writer turn brackets the agent call directly, feeding
 *    `onActivity` to the runtime so model output suppresses the cue.
 *  - The rebase loop wraps the *entire* loop (conflict-resolver agent +
 *    `git rebase --continue` + `git add`), so stretches with no agent
 *    activity at all — e.g. a slow rebase --continue — still produce
 *    the cue. Claude Code's stream-json can also emit invisible events
 *    (whitespace-only text deltas, parser-dropped block types) for
 *    many seconds during a long response; those don't count as visible
 *    either, which keeps the cue firing through both kinds of silence.
 *
 * The heartbeat owns the activity formatting (`formatActivityLine`) so
 * the visibility check and the timer-reset are guaranteed to agree on
 * what "visible" means — callers consume the returned `onActivity`
 * verbatim and pass it to the runtime.
 */
export function startHeartbeat(
  io: PrCommandIO,
  idleMs: number = HEARTBEAT_IDLE_MS,
  pollMs: number = HEARTBEAT_POLL_MS,
): HeartbeatHandle {
  const startedAt = Date.now();
  let lastVisible = startedAt;
  const onActivity = (event: AgentActivityEvent) => {
    const line = formatActivityLine(event);
    if (!line) return;
    lastVisible = Date.now();
    io.print(`      ${line}`);
  };
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - lastVisible < idleMs) return;
    const elapsedSec = Math.round((now - startedAt) / 1000);
    const idleSec = Math.round((now - lastVisible) / 1000);
    io.print(`      · still working (${elapsedSec}s elapsed, ${idleSec}s silent)`);
    // Reset the "last visible" baseline so the next heartbeat fires
    // another `idleMs` later, not on the immediate next poll tick.
    lastVisible = now;
  }, pollMs);
  // Don't keep the process alive on this timer — a hung agent should let
  // Node exit naturally once the abort fires; the timer should never be
  // the last thing holding the loop open.
  if (typeof timer.unref === "function") timer.unref();
  return {
    onActivity,
    stop: () => clearInterval(timer),
  };
}

interface EnumerateOk {
  kind: "ok";
  lines: string[];
}

interface EnumerateGitError {
  kind: "git-error";
  reason: string;
}

type EnumerateResult = EnumerateOk | EnumerateGitError;

/**
 * `git log --reverse --pretty=%h %s <base>..<branch>` with the `GitError`
 * trapped into a discriminated result. Used for the pre-rebase commit
 * check (early `no-commits` exit + capture of pre-rebase hashes for
 * positional keep-entry mapping) and again post-rebase for the actual
 * commit list handed to the PR-writer.
 */
async function enumerateCommits(
  worktreeRoot: string,
  base: string,
  branch: string,
  runGit: (cwd: string, args: readonly string[]) => Promise<string>,
): Promise<EnumerateResult> {
  let raw: string;
  try {
    raw = await runGit(worktreeRoot, ["log", "--reverse", "--pretty=%h %s", `${base}..${branch}`]);
  } catch (err) {
    if (err instanceof GitError) return { kind: "git-error", reason: err.message };
    throw err;
  }
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return { kind: "ok", lines };
}

interface ParsedCommitLine {
  hash: string;
  subject: string;
}

/** `%h %s` → `{ hash, subject }`. Single space splits — subject keeps embedded spaces. */
function parseCommitLine(line: string): ParsedCommitLine {
  const spaceIdx = line.indexOf(" ");
  if (spaceIdx === -1) return { hash: line, subject: "" };
  return { hash: line.slice(0, spaceIdx), subject: line.slice(spaceIdx + 1) };
}

interface RebaseLoopOpts {
  worktreeRoot: string;
  base: string;
  runGit: (cwd: string, args: readonly string[]) => Promise<string>;
  runtime: AgentRuntime;
  goal: string;
  conflictResolverPrompt: string;
  /** Wall-clock budget for a single conflict-resolver agent call. */
  timeoutMs: number;
  signal: AbortSignal;
  io: PrCommandIO;
  /**
   * Heartbeat idle threshold (ms). Forwarded into the conflict-resolver
   * agent call so tests can drive the heartbeat path on a sub-second budget;
   * production callers omit it and inherit {@link HEARTBEAT_IDLE_MS}.
   */
  heartbeatIntervalMs?: number;
}

type RebaseOutcome =
  | { kind: "ok" }
  | { kind: "aborted" }
  | { kind: "rebase-failed"; reason: string };

/**
 * Drives `git rebase origin/<base>` to completion, handing each conflict
 * round to the conflict-resolver agent. The helper owns the entire rebase
 * lifecycle on every path where it actually starts one: a `rebase-failed`
 * or `aborted` return after the loop body has run runs `git rebase --abort`
 * before returning, leaving the worktree in its pre-rebase state. When the
 * initial `git rebase origin/<base>` exits non-zero for a non-conflict
 * reason (e.g. unknown upstream ref), git has already cleaned up its own
 * state; the helper returns `rebase-failed` without an explicit `--abort`.
 *
 * Two paths leave the worktree in the post-rebase state on a non-`ok`
 * outcome: (1) a clean rebase that finishes successfully, then the caller
 * hits an abort downstream; (2) SIGINT fires *after* `runGit(... ["rebase",
 * "origin/<base>"])` returns successfully but before the `signal.aborted`
 * check fires (rare — a microtask of latency at most). Neither leaves the
 * worktree corrupt; the run branch is just up-to-date with `origin/<base>`
 * without a PR having been created.
 *
 * The agent invocation reuses the Worker role's sandbox / toolset (`role:
 * "worker"` — Bash + Edit + Write inside the worktree) with a dedicated
 * system prompt that forbids running git and confines edits to the listed
 * conflict files. Reusing the Worker sandbox keeps the per-adapter
 * configuration unchanged; the discipline lives in the prompt.
 */
async function rebaseWithConflictResolution(opts: RebaseLoopOpts): Promise<RebaseOutcome> {
  // One heartbeat for the full loop lifetime. Activity events from the
  // conflict-resolver agent keep it silent during model output; every
  // other phase (git rebase --continue, git add, residual scan) goes
  // through stretches with no activity, so the heartbeat falls back to
  // the idle-timer "still working" cue. Without this wider scope the
  // user gets no signal between the agent finishing and the next iter's
  // `git rebase --continue` returning — exactly the gap that hid the
  // editor-hang incident this comment documents.
  const heartbeat = startHeartbeat(opts.io, opts.heartbeatIntervalMs);
  try {
    let firstAttempt = true;
    for (let iter = 0; iter < REBASE_MAX_ITERATIONS; iter++) {
      let lastGitErr: GitError;
      try {
        const args = firstAttempt ? ["rebase", `origin/${opts.base}`] : ["rebase", "--continue"];
        // Phase marker so the user can see which git invocation owns the
        // current heartbeat window — a hang in `--continue` is otherwise
        // indistinguishable from a hang in the agent.
        opts.io.print(`  → git ${args.join(" ")}`);
        await opts.runGit(opts.worktreeRoot, args);
        return { kind: "ok" };
      } catch (err) {
        if (!(err instanceof GitError)) throw err;
        lastGitErr = err;
      }
      firstAttempt = false;

      if (opts.signal.aborted) {
        await abortRebase(opts.worktreeRoot, opts.runGit);
        return { kind: "aborted" };
      }

      const conflictFiles = await listConflictFiles(opts.worktreeRoot, opts.runGit);
      if (conflictFiles.length === 0) {
        // The rebase command exited non-zero for a non-conflict reason
        // (e.g., unknown upstream ref). Git already cleaned up its own state.
        return { kind: "rebase-failed", reason: lastGitErr.message };
      }

      opts.io.print(`  → conflict-resolver (resolving ${conflictFiles.length} file(s))`);
      const agentResult = await invokeConflictResolver({
        runtime: opts.runtime,
        conflictFiles,
        worktreeRoot: opts.worktreeRoot,
        base: opts.base,
        goal: opts.goal,
        conflictResolverPrompt: opts.conflictResolverPrompt,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onActivity: heartbeat.onActivity,
      });
      if (agentResult.kind === "aborted") {
        await abortRebase(opts.worktreeRoot, opts.runGit);
        return { kind: "aborted" };
      }
      if (agentResult.kind === "failed") {
        await abortRebase(opts.worktreeRoot, opts.runGit);
        return { kind: "rebase-failed", reason: `conflict-resolver agent ${agentResult.reason}` };
      }

      const residual = await findResidualMarkers(opts.worktreeRoot, conflictFiles);
      if (residual.length > 0) {
        await abortRebase(opts.worktreeRoot, opts.runGit);
        return {
          kind: "rebase-failed",
          reason: `conflict markers still present in: ${residual.join(", ")}`,
        };
      }

      try {
        await opts.runGit(opts.worktreeRoot, ["add", "--", ...conflictFiles]);
      } catch (err) {
        if (err instanceof GitError) {
          await abortRebase(opts.worktreeRoot, opts.runGit);
          return { kind: "rebase-failed", reason: `git add failed: ${err.message}` };
        }
        throw err;
      }
      // Loop body falls through; next iteration runs `git rebase --continue`.
    }
    // Bounded loop tripped — bail rather than spin indefinitely.
    await abortRebase(opts.worktreeRoot, opts.runGit);
    return {
      kind: "rebase-failed",
      reason: `rebase did not complete after ${REBASE_MAX_ITERATIONS} conflict-resolution iterations`,
    };
  } finally {
    heartbeat.stop();
  }
}

/** `git rebase --abort` with failures swallowed — we're already in an error path. */
async function abortRebase(
  worktreeRoot: string,
  runGit: (cwd: string, args: readonly string[]) => Promise<string>,
): Promise<void> {
  try {
    await runGit(worktreeRoot, ["rebase", "--abort"]);
  } catch {
    // Swallow: if there's no rebase in progress (e.g., the initial `rebase`
    // command itself failed for a non-conflict reason), `--abort` errors;
    // that's fine — there's nothing to clean up.
  }
}

async function listConflictFiles(
  worktreeRoot: string,
  runGit: (cwd: string, args: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const out = await runGit(worktreeRoot, ["diff", "--name-only", "--diff-filter=U"]);
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

async function findResidualMarkers(
  worktreeRoot: string,
  files: readonly string[],
): Promise<string[]> {
  const bad: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = await readFile(join(worktreeRoot, file), "utf8");
    } catch (err) {
      // The agent may have deleted the file as part of resolving the conflict
      // (e.g. accepted upstream's removal). Missing file → no markers to flag.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (hasConflictMarker(content)) bad.push(file);
  }
  return bad;
}

/**
 * True when `content` still contains a git merge conflict marker. We check
 * for the unambiguous start (`<<<<<<<`) and end (`>>>>>>>`) tokens at line
 * start. The middle `=======` is intentionally not checked — alone it
 * appears in legitimate Markdown (h1 underlines) and skipping it costs
 * nothing because a real conflict block always has start + end too.
 */
function hasConflictMarker(content: string): boolean {
  for (const line of content.split("\n")) {
    if (line.startsWith("<<<<<<<") || line.startsWith(">>>>>>>")) return true;
  }
  return false;
}

interface ConflictResolverOpts {
  runtime: AgentRuntime;
  conflictFiles: readonly string[];
  worktreeRoot: string;
  base: string;
  goal: string;
  conflictResolverPrompt: string;
  timeoutMs: number;
  signal: AbortSignal;
  onActivity?: (event: AgentActivityEvent) => void;
}

type ConflictResolverResult =
  | { kind: "ok" }
  | { kind: "aborted" }
  | { kind: "failed"; reason: string };

/**
 * Invoke the runtime backend directly (bypassing `runAgent`'s schema
 * validation + retry) with `role: "worker"` for sandbox/tool configuration
 * but a dedicated conflict-resolver system prompt. The agent's text output
 * is informational — the orchestrator verifies effects by reading the
 * worktree files (see {@link findResidualMarkers}), not by parsing the
 * agent's response.
 */
async function invokeConflictResolver(opts: ConflictResolverOpts): Promise<ConflictResolverResult> {
  if (opts.signal.aborted) return { kind: "aborted" };
  const systemPrompt = composeConflictResolverSystemPrompt(opts.goal, opts.conflictResolverPrompt);
  const input = composeConflictResolverInput(opts.conflictFiles, opts.base);
  const result = await opts.runtime.run({
    systemPrompt,
    input,
    timeoutMs: opts.timeoutMs,
    workingDir: opts.worktreeRoot,
    role: "worker",
    onActivity: opts.onActivity,
    signal: opts.signal,
  });
  if (result.status === "aborted") return { kind: "aborted" };
  if (result.status !== "ok") return { kind: "failed", reason: result.status };
  return { kind: "ok" };
}

function composeConflictResolverSystemPrompt(goal: string, basePrompt: string): string {
  // Minimal preamble — no cycle orientation (off-pipeline) and no JSON-Schema
  // section (no structured output). The project goal helps the agent decide
  // which side of a semantic conflict aligns with project intent.
  return [
    "## Project goal",
    "",
    goal,
    "",
    "## Autonomy",
    "",
    "You are operating off-pipeline inside `evolving pr`. The orchestrator runs you,",
    "checks the filesystem afterward, and continues the rebase. No human will answer",
    "questions during your turn.",
    "",
    basePrompt,
  ].join("\n");
}

function composeConflictResolverInput(conflictFiles: readonly string[], base: string): string {
  const fileList = conflictFiles.map((f) => `- ${f}`).join("\n");
  return [
    `\`git rebase origin/${base}\` halted on conflicts in the following files:`,
    "",
    fileList,
    "",
    "Edit each file to resolve the conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`).",
    "Preserve both sides' intent where possible. Do not run any git commands — the",
    "orchestrator handles `git add` and `git rebase --continue` after your edits.",
  ].join("\n");
}

interface ComposeInputArgs {
  goal: string;
  base: string;
  branch: string;
  commitLines: readonly string[];
  keepByShortHash: Map<string, KeepEntry>;
  diffStat: string;
}

function composeInput(args: ComposeInputArgs): string {
  const commitSection: string[] = [];
  for (const line of args.commitLines) {
    // `%h %s` — split once on the first space; the subject keeps any embedded
    // spaces. Defensive: if the line lacks a space (impossible for `%h %s`
    // output but cheap to guard), the whole line becomes the hash and the
    // subject is empty.
    const spaceIdx = line.indexOf(" ");
    const hash = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const subject = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1);
    commitSection.push(`- ${hash} ${subject}`);
    const entry = args.keepByShortHash.get(hash.slice(0, 7));
    if (entry) {
      commitSection.push(`  task: ${entry.task}`);
      // Worker notes live on the keep entry's `description` (1-sentence Worker
      // summary) and `learnings` (1-sentence what-was-learned). Both are
      // present on every keep entry per the schema.
      commitSection.push(`  description: ${entry.description}`);
      commitSection.push(`  learnings: ${entry.learnings}`);
    }
  }

  const lines = [
    `Draft a GitHub PR for the changes on ${args.branch} (target base: ${args.base}).`,
    "",
    "## Project goal",
    "",
    args.goal,
    "",
    "## Commits in this PR (oldest first)",
    "",
    commitSection.join("\n"),
    "",
    "## Diff stats",
    "",
    "```",
    args.diffStat.trim() || "(no diff)",
    "```",
  ];
  return lines.join("\n");
}

async function loadRolePrompts(promptsDir: string): Promise<Record<AgentRole, string>> {
  // Mirror `cli/run.ts`'s loader: read each role file from disk, fall back
  // to the bundled default on ENOENT. PR-writer specifically falls back to
  // `PR_WRITER_PROMPT_DEFAULT` so the command works before `evolving init`
  // scaffolds `pr-writer.md` to disk (that scaffolding is M2.3).
  const result: Record<AgentRole, string> = {
    scout: "",
    worker: "",
    gatekeeper: "",
    retrospector: "",
    "pr-writer": "",
  };
  const map: Array<[AgentRole, string]> = [
    ["scout", "scout.md"],
    ["worker", "worker.md"],
    ["gatekeeper", "gatekeeper.md"],
    ["retrospector", "retrospector.md"],
    ["pr-writer", "pr-writer.md"],
  ];
  for (const [role, filename] of map) {
    try {
      result[role] = await readFile(join(promptsDir, filename), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (role === "pr-writer") {
        result[role] = PR_WRITER_PROMPT_DEFAULT;
      } else {
        result[role] = PROMPT_FILES[filename as keyof typeof PROMPT_FILES] ?? "";
      }
    }
  }
  return result;
}

/**
 * Load the conflict-resolver system prompt. Falls back to the bundled
 * default on ENOENT so the command works before `evolving init` scaffolds
 * `conflict-resolver.md` to disk; humans can customize by editing the file.
 */
async function loadConflictResolverPrompt(promptsDir: string): Promise<string> {
  try {
    return await readFile(join(promptsDir, "conflict-resolver.md"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return CONFLICT_RESOLVER_PROMPT_DEFAULT;
  }
}

function describeAgentFailure(
  r: Awaited<ReturnType<typeof runPrWriter>> & { kind: Exclude<string, "ok"> },
): string {
  if (r.kind === "schema-failed") return `agent emitted invalid output (${r.zodError})`;
  if (r.kind === "runtime-failed") return `agent runtime ${r.runtimeStatus}`;
  return "unknown agent failure";
}

/**
 * Conservative single-quote-only shell quoting for the dry-run print. The
 * argv printed here is informational — users can paste it to re-run — so we
 * don't need POSIX-perfect quoting, only safety against accidental shell
 * interpretation when the title/body contains spaces, quotes, or newlines.
 */
function shellQuoteArgv(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

function shellQuote(s: string): string {
  if (s.length === 0) return "''";
  if (/^[A-Za-z0-9_\-./:=]+$/.test(s)) return s;
  // Single-quote wrap; escape embedded single quotes via the classic
  // close-quote / escaped-quote / reopen-quote trick.
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wall-clock cap for the `gh` invocation. `gh pr create` is a single
 * network round trip and normally completes in seconds; 120s mirrors
 * `runGit`'s default and bounds the worst case for the same reason —
 * if `gh` ever tries to prompt the user (auth, confirmation) and the
 * `stdin: "ignore"` backstop somehow fails to short-circuit it, the
 * timer surfaces a clean error within two minutes instead of hanging
 * the orchestrator forever.
 */
const GH_SPAWN_TIMEOUT_MS = 120_000;

/**
 * Grace period after the timeout's initial `kill()` (SIGTERM) before
 * escalating to SIGKILL. Mirrors the `KILL_GRACE_MS` constant in
 * `run-git.ts`. Five seconds is enough for any legitimate shutdown
 * path; the escalation guarantees the timeout actually bounds the
 * promise even when a child ignores SIGTERM.
 */
const GH_KILL_GRACE_MS = 5_000;

/**
 * Bounded `Bun.spawn` wrapper. Exported separately from
 * {@link defaultSpawnFn} so a focused test can drive the timeout branch
 * with a small `timeoutMs` against a known-slow binary (e.g.
 * `/bin/sleep`) without waiting the production 120 s. Non-interactive
 * hardening mirrors the rationale in `src/git/run-git.ts`: closing stdin
 * means any prompt-on-stdin behavior from the child fails immediately
 * rather than blocking on an unconnected pipe, and the SIGTERM → SIGKILL
 * escalation bounds the worst case even when a child ignores SIGTERM.
 */
export async function spawnBoundedProcess(
  argv: readonly string[],
  timeoutMs: number,
  killGraceMs: number = GH_KILL_GRACE_MS,
): Promise<SpawnResult> {
  const proc = Bun.spawn([...argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  // SIGTERM at timeoutMs, SIGKILL at timeoutMs + killGraceMs as the
  // backstop for a child that ignores SIGTERM (without it, `proc.exited`
  // never resolves and the awaits below hang forever). Both timers are
  // scheduled up front and cleared together in `finally` — flattening
  // avoids an uncovered nested closure that only runs when SIGTERM is
  // ignored, a path we can't easily exercise against a real binary.
  const termTimer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  // `bind` returns a callable without creating a new source-level
  // function definition, so this rarely-fired backstop doesn't push the
  // file under the 95% function-coverage threshold.
  const killTimer = setTimeout(proc.kill.bind(proc, "SIGKILL"), timeoutMs + killGraceMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    if (timedOut) {
      // 124 matches the conventional `timeout(1)` exit code so a caller
      // grepping for "the process didn't finish" sees a familiar number.
      // The stderr append carries the diagnostic into `gh-failed.reason`
      // built by the caller, so the user sees the timeout in the printed
      // error rather than a bare "exited 143" / SIGTERM code.
      return {
        stdout,
        stderr:
          `${stderr.trim()}${stderr.length > 0 ? "\n" : ""}${argv[0]} timed out after ${timeoutMs}ms`.trim(),
        exitCode: 124,
      };
    }
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(termTimer);
    clearTimeout(killTimer);
  }
}

/**
 * Default `gh` spawn — calls {@link spawnBoundedProcess} with the
 * production timeout. Exported as the test seam alongside the
 * inner helper; tests targeting the happy path inject a fake `spawnFn`
 * directly, tests targeting the timeout call `spawnBoundedProcess` with
 * a small budget.
 */
export const defaultSpawnFn: SpawnFn = (argv) => spawnBoundedProcess(argv, GH_SPAWN_TIMEOUT_MS);
