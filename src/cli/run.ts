/**
 * `evolving run` — the outer loop the CLI invokes.
 *
 * Owns the concerns runCycle deliberately doesn't:
 *
 *   - Lockfile lifecycle: acquire on startup, release on every exit path
 *     (clean exit, signal, exception, post-loop end-of-run).
 *   - Signal handlers: SIGINT / SIGTERM during a Worker phase reset to
 *     the cycle's checkpoint and release the lock. We register the
 *     handlers once and refresh the captured checkpoint at the start
 *     of every cycle.
 *   - Loop-level safety caps: `safety.maxCyclesWithoutProgress` exits
 *     the loop with a warning when N consecutive cycles produced no
 *     `keep`. `safety.maxTotalTokens` exits when the lifetime token
 *     count exceeds the cap.
 *   - History reload between cycles, log-entry persistence after each.
 *   - Branch / clean-tree pre-flight per spec §8.
 *   - Resolves `--run`/`--label` to a per-run state tree and threads
 *     the run-keyed `worktreeRoot` + sandbox into `runCycle` (spec §5.3).
 *
 * Most behavior is exposed via injectable seams (`io.print`, `now`,
 * `runtimeFactory`) so tests can drive a multi-cycle run without
 * spawning real Claude Code subprocesses or printing to the user's
 * terminal.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadRolePrompts } from "../agent-runtime/default-prompts.js";
import { type AgentRuntime, runtimeFromConfig } from "../agent-runtime/runtime.js";
import type { AgentActivityEvent } from "../agent-runtime/types.js";
import { isCleanWorkingTree, verifyOnBranch } from "../git/branch.js";
import { getCurrentCommitHash, resetToCommit } from "../git/checkpoint.js";
import { runGit } from "../git/run-git.js";
import { scrubBareRepoPlants } from "../git/worktree.js";
import { runBuiltinLoc } from "../orchestrator/builtin-metrics.js";
import type { CarriedBaseline } from "../orchestrator/carried-baseline.js";
import { runMetrics } from "../orchestrator/metrics-runner.js";
import { runCycle } from "../orchestrator/run-cycle.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { acquireLock, type LockData, LockHeldError, releaseLock } from "../persistence/lockfile.js";
import { appendCycleEntry } from "../persistence/log-writer.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { createSandboxManager, type SandboxManager } from "../sandbox/manager.js";
import { buildSandboxProfile } from "../sandbox/profile.js";
import type { Config } from "../schema/config.js";
import type { CycleEntry } from "../schema/log-entry.js";
import type { TestResult } from "../schema/test-result.js";
import { errorMessage } from "../util/errors.js";
import { truncate } from "../util/strings.js";
import { runBaselinePreflight } from "./baseline-preflight.js";

export interface RunCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
  /** When true, run exactly one cycle and exit. */
  once?: boolean;
}

export interface RunCommandIO {
  print: (line: string) => void;
  /** Override `Date.now` for deterministic testing. */
  now?: () => number;
  /** Override the runtime factory for tests. */
  runtimeFactory?: () => AgentRuntime;
  /**
   * Override the registration of process signal handlers. Tests pass a
   * no-op so they don't pollute the real `process` listeners.
   */
  installSignalHandlers?: (handlers: SignalHandlers) => () => void;
  /**
   * Override the per-run sandbox factory. Tests inject a fake to inspect
   * the deps `runCycle` receives without exercising ASRT.
   */
  sandboxFactory?: (args: SandboxFactoryArgs) => SandboxManager;
}

export interface SandboxFactoryArgs {
  userRepoRoot: string;
  worktreeRoot: string;
  runId: string;
  sandboxHome: string;
  sandboxTmp: string;
  network: "allow" | "deny";
  envPassthrough: readonly string[];
}

export interface SignalHandlers {
  /**
   * Returns `{ armFallback: true }` when the signal triggered the hard-abort
   * path (a wedged child might hold the loop open past natural exit, so
   * `makeProcessSignalHandler` arms an 8-second `process.exit(130)` safety
   * net). Returns `{ armFallback: false }` for the graceful first SIGINT and
   * for re-entrant calls — the loop boundary will exit naturally and a
   * fallback timer would otherwise force-exit mid-cycle.
   */
  onSignal: (signal: NodeJS.Signals) => Promise<{ armFallback: boolean }>;
}

export type RunCommandExit =
  | { kind: "ok"; cyclesRan: number }
  | { kind: "lock-held"; reason: string }
  | { kind: "branch-error"; reason: string }
  | { kind: "dirty-tree"; reason: string }
  | { kind: "config-error"; reason: string }
  | { kind: "preflight-test-failed"; reason: string; passed: number; failed: number }
  | { kind: "stopped"; reason: string; cyclesRan: number }
  /**
   * SIGINT/SIGTERM stopped the loop. `reason: "graceful"` for a single
   * Ctrl+C that let the in-flight cycle finish; `reason: "hard"` for the
   * second Ctrl+C (or SIGTERM) that aborted the cycle mid-flight. Distinct
   * from `ok` so scripts can tell "reached goal" from "user stopped me";
   * the dispatcher maps this to POSIX exit 130.
   */
  | { kind: "stopped-by-user"; reason: "graceful" | "hard"; cyclesRan: number }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

/**
 * Resolution table for `--run` / `--label` / no-selector:
 *
 *   --run <id>     → resolveRun({runId})  ─→ ok | not-found | ambiguous
 *   --label <name> → resolveRun({label})  ─→ ok | not-found | ambiguous
 *   (none)         → resolveRun({})       ─→ ok        : auto-resolve sole run
 *                                            not-found : run-not-found exit
 *                                            ambiguous : ambiguous exit
 */
interface Layout {
  runId: string;
  branch: string;
  logPath: string;
  lockPath: string;
  promptsDir: string;
  worktreeRoot: string;
  lastInstall: string;
  violationsDir: string;
  sandboxHomeDir: string;
  sandboxTmpDir: string;
}

async function resolveLayout(
  opts: RunCommandOptions,
): Promise<
  | { kind: "ok"; layout: Layout }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });

  if (result.kind === "ok") {
    return { kind: "ok", layout: runLayout(opts.cwd, result.run.runId) };
  }
  if (result.kind === "ambiguous") {
    return { kind: "ambiguous", runs: result.runs };
  }
  return { kind: "not-found", reason: result.reason };
}

function runLayout(cwd: string, runId: string): Layout {
  const paths = resolveRunPaths(cwd, runId);
  return {
    runId,
    branch: `evolving/${runId}`,
    logPath: paths.logFile,
    lockPath: paths.lockFile,
    promptsDir: paths.promptsDir,
    worktreeRoot: paths.worktreeDir,
    lastInstall: paths.lastInstall,
    violationsDir: paths.violationsDir,
    sandboxHomeDir: paths.sandboxHomeDir,
    sandboxTmpDir: paths.sandboxTmpDir,
  };
}

export async function runCommand(
  opts: RunCommandOptions,
  io: RunCommandIO,
): Promise<RunCommandExit> {
  // Selector resolution. Errors short-circuit before any state mutation.
  const layoutResult = await resolveLayout(opts);
  if (layoutResult.kind === "not-found") {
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
  const configPath = join(opts.cwd, ".evolving/config.json");
  // The cycle operates inside the per-run worktree.
  const cycleCwd = layout.worktreeRoot;
  io.print(`starting run ${layout.runId} on branch ${layout.branch}`);
  io.print(`  worktree: ${layout.worktreeRoot}`);

  // Pre-flight: branch + clean tree per spec §8. Scrub bare-repo plants
  // first — spec §6 (S-R3-3) requires the scrub before every orchestrator-
  // side git invocation, and `verifyOnBranch` / `isCleanWorkingTree` are
  // both git invocations that would otherwise reinterpret a planted layout.
  try {
    await scrubBareRepoPlants(layout.worktreeRoot, layout.runId);
  } catch (err) {
    return { kind: "branch-error", reason: errorMessage(err) };
  }
  try {
    await verifyOnBranch(cycleCwd, layout.branch);
  } catch (err) {
    return { kind: "branch-error", reason: errorMessage(err) };
  }
  if (!(await isCleanWorkingTree(cycleCwd))) {
    return {
      kind: "dirty-tree",
      reason: "working tree is dirty — commit or stash before running",
    };
  }

  // Config load.
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    return { kind: "config-error", reason: errorMessage(err) };
  }

  // Lockfile acquisition.
  const lockData: LockData = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    runId: layout.runId,
  };
  let acquireResult: { warningOnStale: string | null };
  try {
    acquireResult = await acquireLock(layout.lockPath, lockData);
  } catch (err) {
    if (err instanceof LockHeldError) {
      return { kind: "lock-held", reason: err.message };
    }
    throw err;
  }
  if (acquireResult.warningOnStale) io.print(acquireResult.warningOnStale);

  // Signal handlers — capture the current cycle's checkpoint so a *hard*
  // SIGINT (or any SIGTERM) can reset to it. The closure reads
  // `currentCheckpoint` by reference; we initialize it *before* the loop
  // opens and refresh it at the top of every iteration so a signal fired
  // during `loadHistory` (between iterations) still has a valid hash to
  // reset to.
  //
  // Two-stage Ctrl+C:
  //   - First SIGINT  → graceful: set `interrupted`, let the in-flight
  //                     cycle complete naturally, exit at the loop boundary.
  //   - Second SIGINT → hard: also abort `runAbort` so the adapter tears
  //                     down its child; the cycle short-circuits to an
  //                     idle entry (per M1.2) and the `finally` block
  //                     resets the worktree to `currentCheckpoint`.
  //   - SIGTERM       → always hard (service managers have no "polite"
  //                     gesture; treat the first as the last word).
  //   - Third+ SIGINT → re-entrancy guard; ignored.
  await scrubBareRepoPlants(layout.worktreeRoot, layout.runId);
  let currentCheckpoint = await getCurrentCommitHash(cycleCwd);
  const runAbort = new AbortController();
  let interrupted = false;
  let aborted = false;
  const installSignals = io.installSignalHandlers ?? defaultInstallSignalHandlers;
  const removeSignals = installSignals({
    async onSignal(signal) {
      if (signal === "SIGTERM") {
        if (aborted) return { armFallback: false };
        interrupted = true;
        aborted = true;
        io.print("received SIGTERM — aborting");
        runAbort.abort();
        return { armFallback: true };
      }
      // SIGINT path.
      if (!interrupted) {
        interrupted = true;
        io.print(
          "received SIGINT — finishing current cycle then exiting (press Ctrl+C again to abort now)",
        );
        // Do NOT abort runAbort: the in-flight cycle should run to
        // completion on its own (keep / discard / idle) and the
        // `while (!interrupted)` boundary check will exit the loop. The
        // fallback timer must NOT arm here — otherwise an 8-second
        // grace-period would force-exit a cycle still legitimately running.
        return { armFallback: false };
      }
      if (!aborted) {
        aborted = true;
        io.print("received SIGINT again — aborting now");
        runAbort.abort();
        return { armFallback: true };
      }
      // Third+ SIGINT: re-entrancy guard. `aborted` is already true; the
      // abort controller has already fired. Swallow silently so an
      // impatient user mashing Ctrl-C doesn't double-log "aborting now."
      return { armFallback: false };
    },
  });

  // Role prompts — read each from disk; fall back to default if missing.
  const rolePrompts = await loadRolePrompts(layout.promptsDir);
  const runtime = io.runtimeFactory ? io.runtimeFactory() : runtimeFromConfig(config);

  // Per-run sandbox: build once, reuse across cycles. The sandbox-private
  // $HOME / $TMPDIR live under `.evolving/runs/<runId>/` (init pre-creates
  // them); re-ensure they exist here so a manual `rm -rf` of the run state
  // between cycles is not fatal — `mkdir { recursive: true }` is a no-op
  // when they already exist.
  mkdirSync(layout.sandboxHomeDir, { recursive: true, mode: 0o755 });
  mkdirSync(layout.sandboxTmpDir, { recursive: true, mode: 0o755 });
  const sandboxFactory = io.sandboxFactory ?? defaultSandboxFactory;
  const network = config.runtime.network ?? "allow";
  const envPassthrough = config.runtime.env?.passthrough ?? [];
  const sandbox = sandboxFactory({
    userRepoRoot: opts.cwd,
    worktreeRoot: layout.worktreeRoot,
    runId: layout.runId,
    sandboxHome: layout.sandboxHomeDir,
    sandboxTmp: layout.sandboxTmpDir,
    network,
    envPassthrough,
  });

  // Baseline preflight — fail fast if the test command itself is
  // broken in the sandbox. Without this, every cycle silently crashes
  // at `baseline → runtime_error` until `safety.maxCyclesWithoutProgress`
  // trips, wasting the user's time and producing nothing actionable.
  // The lock is already held; release it before returning the
  // preflight-failed exit so a follow-up `evolving run` isn't blocked.
  io.print(`baseline preflight: \`${config.testing.command}\` (this may take a moment)...`);
  const preflight = await runBaselinePreflight({
    cwd: cycleCwd,
    command: config.testing.command,
    sandbox,
    signal: runAbort.signal,
  });
  if (!preflight.ok) {
    if ("aborted" in preflight && preflight.aborted) {
      // User Ctrl+C during preflight — don't surface as a misleading
      // "test command failed" since no test actually failed. The lock
      // and signal handlers still need to be cleaned up before we exit.
      await releaseLock(layout.lockPath);
      removeSignals();
      return {
        kind: "stopped",
        reason: "baseline preflight cancelled by user",
        cyclesRan: 0,
      };
    }
    const reason =
      `baseline preflight: \`${config.testing.command}\` failed ` +
      `(${preflight.passed} pass / ${preflight.failed} fail) — ` +
      `the project's test command must succeed before any cycle runs.`;
    io.print(reason);
    io.print(preflight.summary);
    io.print(`run \`${config.testing.command}\` locally to debug.`);
    await releaseLock(layout.lockPath);
    removeSignals();
    return {
      kind: "preflight-test-failed",
      reason,
      passed: preflight.passed,
      failed: preflight.failed,
    };
  }

  // Seed cycle 1's baseline from the preflight so it doesn't re-run the
  // identical suite against the identical tree.
  let carriedBaseline: CarriedBaseline | undefined = await buildSeedBaseline(
    cycleCwd,
    config,
    sandbox,
    runAbort.signal,
    preflight.result,
  );

  // Loop.
  let cyclesRan = 0;
  let consecutiveNonKeep = 0;
  let lifetimeTokens = 0;
  let exit: RunCommandExit = { kind: "ok", cyclesRan: 0 };

  try {
    while (!interrupted) {
      const loaded = await loadHistory(layout.logPath);
      const history = loaded.entries;
      if (loaded.malformedSkipped > 0) {
        io.print(`history: skipped ${loaded.malformedSkipped} malformed line(s)`);
      }
      const cycleNumber = (history[history.length - 1]?.cycle ?? 0) + 1;

      // Spec §6 (S-R3-3): scrub before every orchestrator-side git
      // invocation, including the per-iteration checkpoint capture.
      // runCycle's own preflight scrub fires inside `runCycle`, but it
      // runs *after* this `getCurrentCommitHash`.
      await scrubBareRepoPlants(layout.worktreeRoot, layout.runId);
      currentCheckpoint = await getCurrentCommitHash(cycleCwd);

      io.print(`▸ cycle ${cycleNumber} starting`);
      const entry = await runCycle({
        cwd: cycleCwd,
        config,
        cycleNumber,
        history,
        runtime,
        rolePrompts,
        logPath: layout.logPath,
        sandbox,
        runId: layout.runId,
        worktreeRoot: layout.worktreeRoot,
        lastInstallStamp: layout.lastInstall,
        violationsDir: layout.violationsDir,
        signal: runAbort.signal,
        carriedBaseline,
        onBaselineCaptured: (next) => {
          carriedBaseline = next;
        },
        onMetricResult: (phase, event) => {
          // Skip the success and the skipped-by-sampling cases — both are
          // expected. Surface anything that signals a misconfigured metric so
          // the user notices before relying on the (silent) `null` endpoint.
          if (event.reason === null || event.reason === "skipped") return;
          io.print(`metric ${event.name} (${phase}): ${event.reason}`);
        },
        onPhase: (phase) => {
          io.print(`  → ${phaseLabel(phase)}`);
        },
        onActivity: (_phase, event) => {
          const line = formatActivityLine(event, cycleCwd);
          if (line) io.print(`      ${line}`);
        },
      });

      await appendCycleEntry(layout.logPath, entry);
      // Refresh `currentCheckpoint` immediately after the log entry persists.
      // Without this, a hard-abort SIGINT fired in the gap between *this*
      // iteration's commit landing and the *next* iteration's checkpoint
      // refresh (top of loop) would target the previous iteration's
      // checkpoint and roll back the just-kept commit. Refreshing here
      // tightens the window to "between the commit and `appendCycleEntry`"
      // (handled by the HEAD-vs-checkpoint guard in the `finally` block).
      try {
        currentCheckpoint = await getCurrentCommitHash(cycleCwd);
      } catch {
        // Best-effort refresh — a transient git failure here shouldn't
        // tear down a cycle whose work already landed. The finally-block
        // HEAD-vs-checkpoint guard is the load-bearing protection.
      }
      cyclesRan++;
      lifetimeTokens += entry.tokens.scout + entry.tokens.worker + entry.tokens.gatekeeper;

      io.print(formatCycleSummary(entry));

      if (entry.status === "keep") {
        consecutiveNonKeep = 0;
      } else {
        consecutiveNonKeep++;
      }

      if (opts.once) break;

      if (consecutiveNonKeep >= config.safety.maxCyclesWithoutProgress) {
        exit = {
          kind: "stopped",
          reason: `${consecutiveNonKeep} cycles without a keep — exiting per safety.maxCyclesWithoutProgress`,
          cyclesRan,
        };
        io.print(exit.reason);
        break;
      }
      if (lifetimeTokens >= config.safety.maxTotalTokens) {
        exit = {
          kind: "stopped",
          reason: `lifetime token cap reached (${lifetimeTokens} ≥ ${config.safety.maxTotalTokens})`,
          cyclesRan,
        };
        io.print(exit.reason);
        break;
      }
    }
    if (exit.kind === "ok") {
      // Distinguish "loop ran to a natural stopping condition" from "user
      // pressed Ctrl+C". The `interrupted` flag is set by both the graceful
      // and hard SIGINT paths; `aborted` distinguishes them. Scripts that
      // poll the exit code can now tell the two apart from `ok`/`stopped`.
      if (interrupted) {
        exit = { kind: "stopped-by-user", reason: aborted ? "hard" : "graceful", cyclesRan };
      } else {
        exit = { kind: "ok", cyclesRan };
      }
    }
  } finally {
    // Order matters:
    //   1. Scrub + reset (hard-abort only). The graceful path lets the
    //      cycle's own commit/discard run to completion, so no reset is
    //      needed — and forcibly resetting would clobber a `keep` that
    //      landed just before the next-iteration boundary check exited
    //      the loop. The hard-abort path, by contrast, killed the Worker
    //      mid-flight; `currentCheckpoint` is the right target to wipe
    //      any uncommitted edits — UNLESS the Worker already produced a
    //      commit this iteration (HEAD ≠ currentCheckpoint). That can
    //      happen on a second-SIGINT race fired *after* `runCycle`
    //      returned a `keep` but *before* (or during) `appendCycleEntry`
    //      persisted the log. Resetting to `currentCheckpoint` there
    //      would silently destroy the kept commit. Instead, when HEAD has
    //      moved we run `git reset --hard HEAD` to clean any uncommitted
    //      residue without rolling back the commit itself.
    //   2. Release the lock BEFORE removing the signal handlers — if a
    //      SIGINT fires in the gap between `removeSignals()` and the OS
    //      delivering the default exit, no handler runs and the lock
    //      stays behind. Releasing first means the lock is gone in
    //      either case.
    if (aborted) {
      try {
        await scrubBareRepoPlants(layout.worktreeRoot, layout.runId);
        const headNow = await getCurrentCommitHash(cycleCwd);
        if (headNow === currentCheckpoint) {
          await resetToCommit(cycleCwd, currentCheckpoint);
        } else {
          // A commit was produced this iteration. Preserve it; only clean
          // any uncommitted dirty state on top of it.
          await runGit(cycleCwd, ["reset", "--hard", "HEAD"]);
        }
      } catch (err) {
        io.print(`reset failed: ${errorMessage(err)}`);
      }
    }
    await releaseLock(layout.lockPath);
    removeSignals();
  }

  return exit;
}

/**
 * Assemble cycle 1's seed baseline from the preflight's test result. The
 * preflight only ran tests; we run metrics + LOC once here (cycleNumber 1,
 * matching cycle 1's own sampling decision) so cycle 1 can reuse the
 * preflight's TestResult as a full bundle instead of re-running the identical
 * suite against the identical tree. The caller passes the preflight's
 * `TestResult` in rather than recomputing it.
 *
 * Metrics+LOC run unconditionally here; if cycle 1 reinstalls, runCycle's
 * guard re-measures and discards this seed. Running them unconditionally is
 * accepted (cheap; whether an install is needed isn't statically known here).
 */
async function buildSeedBaseline(
  cwd: string,
  config: Config,
  sandbox: SandboxManager,
  signal: AbortSignal | undefined,
  tests: TestResult,
): Promise<CarriedBaseline> {
  const commit = await getCurrentCommitHash(cwd);
  const metrics = await runMetrics({
    cwd,
    cycleNumber: 1,
    metrics: config.metrics,
    sandbox,
    signal,
  });
  const loc = await runBuiltinLoc({ cwd });
  return { commit, tests, metrics, loc: loc.value };
}

const defaultSandboxFactory = (args: SandboxFactoryArgs): SandboxManager => {
  const profile = buildSandboxProfile({
    userRepoRoot: args.userRepoRoot,
    worktreeRoot: args.worktreeRoot,
    runId: args.runId,
    sandboxHome: args.sandboxHome,
    sandboxTmp: args.sandboxTmp,
    network: args.network,
    envPassthrough: [...args.envPassthrough],
    homePath: homedir(),
  });
  return createSandboxManager({ profile });
};

export function formatCycleSummary(entry: CycleEntry): string {
  const tok = entry.tokens.scout + entry.tokens.worker + entry.tokens.gatekeeper;
  const sec = entry.duration_s.toFixed(1);
  // A bare `discard` hides *why* the cycle was thrown away — a timeout, a
  // runtime fault, and a Gatekeeper rejection all look identical otherwise.
  // Surface the phase/code/reason inline (the same shape `render-history`
  // uses), so the live run is self-explanatory without grepping the log.
  const status =
    entry.status === "discard"
      ? `discard (${entry.phase} phase: ${entry.code} — ${truncate(entry.reason, SUMMARY_REASON_MAX)})`
      : entry.status;
  return `cycle ${entry.cycle}: ${status} · ${sec}s · ${tok} tokens`;
}

/** Cap on the discard `reason` shown in the live cycle summary. */
const SUMMARY_REASON_MAX = 120;

/**
 * Renders an agent activity event as a one-line progress entry. Returns
 * an empty string for events that should be skipped (e.g. an
 * `assistant-text` block that's pure whitespace).
 *
 * Tool inputs are summarized with a backend-agnostic heuristic: probe a
 * priority-ordered list of common "primary input" keys (`command`,
 * `file_path`, `pattern`, etc.); fall back to the first non-empty string
 * value, then to a JSON stringification. This handles built-in Claude
 * Code tools, Codex stream items, MCP tools (`mcp__server__name`), and
 * any future custom palette without a hardcoded registry. Everything is
 * truncated to {@link ACTIVITY_LINE_MAX} characters so a long tool input
 * or chatty narration doesn't dominate the terminal.
 *
 * When `workingDir` is given, a tool detail drawn from a path-typed input
 * key ({@link PATH_INPUT_KEYS}) that is an absolute path under that
 * directory is shown relative to it — so a worker editing
 * `<worktree>/src/orchestrator/run-cycle.ts` logs `· Edit:
 * src/orchestrator/run-cycle.ts` instead of leaking the opaque, ephemeral
 * worktree-hash prefix the user never navigates to. Only path-typed keys
 * are relativized: a `command` (Bash) that happens to begin with the
 * worktree path is left intact, since stripping it would disguise a shell
 * invocation as a file path. A path outside `workingDir` is left absolute
 * (no `../..` rewriting). The `assistant-text` branch carries no path, so
 * relativization doesn't apply to it.
 */
export function formatActivityLine(event: AgentActivityEvent, workingDir?: string): string {
  if (event.kind === "assistant-text") {
    const summary = firstLine(event.text);
    if (summary.length === 0) return "";
    return `· ${truncate(summary, ACTIVITY_LINE_MAX)}`;
  }
  const detail = toolInputSummary(event.input, workingDir);
  return detail ? `· ${event.tool}: ${truncate(detail, ACTIVITY_LINE_MAX)}` : `· ${event.tool}`;
}

const ACTIVITY_LINE_MAX = 100;

/**
 * Keys probed in priority order for the one-line tool-input summary.
 * Ordering matters: a Bash call with both `command` and `description`
 * should surface the command. Keep this list short and ordered by
 * specificity (the most identifying field first); the trailing
 * `Object.values` sweep handles anything not listed.
 */
const PRIMARY_INPUT_KEYS = [
  "command", // Bash, Codex command_execution
  "file_path", // Read/Edit/Write/NotebookEdit
  "path", // Glob/Grep + many file-oriented MCP tools
  "pattern", // Glob/Grep
  "query", // WebSearch + search-style MCP tools
  "url", // WebFetch
  "description", // Task + generic
  "prompt", // Task
  "name", // generic identifier-style field
];

/**
 * Subset of {@link PRIMARY_INPUT_KEYS} whose value is a filesystem path.
 * Only these are relativized against `workingDir` — a `command` or `query`
 * is left verbatim even if it happens to begin with the worktree path.
 */
const PATH_INPUT_KEYS = new Set(["file_path", "path"]);

function firstLine(text: string): string {
  const idx = text.indexOf("\n");
  const head = idx === -1 ? text : text.slice(0, idx);
  return head.trim();
}

function toolInputSummary(input: Record<string, unknown>, workingDir?: string): string {
  for (const key of PRIMARY_INPUT_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v.length > 0) {
      const head = firstLine(v);
      return PATH_INPUT_KEYS.has(key) ? relativizeToWorkingDir(head, workingDir) : head;
    }
  }
  // Last-resort sweep: pick the first non-empty string value in declaration
  // order. Catches tools whose primary field has an unexpected name.
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.length > 0) return firstLine(v);
  }
  const json = safeJson(input);
  return json.length > 0 && json !== "{}" ? json : "";
}

/**
 * If `path` is an absolute path nested under `workingDir`, strip the
 * `workingDir/` prefix; otherwise return it unchanged. Tolerates a trailing
 * slash on `workingDir`. A bare match (`path === workingDir`) is left alone —
 * it isn't a sub-path and stripping it would yield an empty detail.
 */
function relativizeToWorkingDir(path: string, workingDir?: string): string {
  if (!workingDir) return path;
  const base = workingDir.endsWith("/") ? workingDir : `${workingDir}/`;
  return path.startsWith(base) ? path.slice(base.length) : path;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case "preflight":
      return "preflight (scrub + checkpoint)";
    case "setup":
      return "setup (installing deps if stale)";
    case "baseline":
      return "baseline tests + metrics";
    case "scout":
      return "scout (picking a task — calling agent)";
    case "worker":
      return "worker (executing task — calling agent)";
    case "test":
      return "post-work tests + metrics";
    case "diff-classifier":
      return "classifying diff";
    case "gatekeeper":
      return "gatekeeper (judging — calling agent)";
    default:
      return phase;
  }
}

export function defaultInstallSignalHandlers(handlers: SignalHandlers): () => void {
  const onSignal = makeProcessSignalHandler(handlers);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/**
 * Wall-clock fallback after a hard-abort `onSignal` resolves. If the
 * natural unwind hasn't exited the process within this many ms, the
 * production handler force-exits with 130. Long enough that adapter
 * teardown + lock release + scrub + reset all complete on the happy
 * path; short enough that a wedged child doesn't strand the user
 * staring at a dead terminal.
 */
export const HARD_ABORT_GRACE_MS = 8_000;

/**
 * Builds the `process.on(SIGINT, ...)` listener for production. Exported
 * so a test can exercise the closure body without actually killing the
 * test runner — pass a fake `exit` that records the call instead of
 * calling `process.exit`, and a fake `scheduleFallback` to step the
 * grace-period timer manually.
 *
 * Two-stage Ctrl+C means the handler must NOT exit immediately: the
 * graceful path (first SIGINT) wants the loop to wind down on its own
 * and the process to exit naturally when `runCommand` returns. Only the
 * hard-abort path arms a fallback timer — `runAbort.signal` aborted the
 * adapter's child, but a wedged adapter might still hold the event loop
 * past the natural exit point; the fallback is the safety net.
 *
 * The fallback timer is `.unref()`'d so it doesn't keep the loop alive
 * when the natural exit fires first.
 */
export function makeProcessSignalHandler(
  handlers: SignalHandlers,
  exit: (code: number) => void = (c) => process.exit(c),
  scheduleFallback: (fn: () => void, ms: number) => void = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
  },
): (signal: NodeJS.Signals) => void {
  let fallbackArmed = false;
  return (signal: NodeJS.Signals) => {
    // The handler reports `{ armFallback }`. Only arm on the hard-abort
    // path — arming on the graceful first SIGINT would force-exit a cycle
    // that's still legitimately running past the 8-second window. If the
    // cleanup itself rejects we *don't know* which path it was; conservatively
    // arm the fallback so a broken handler can't leave the process hanging.
    handlers
      .onSignal(signal)
      .then(
        ({ armFallback }) => armFallback,
        () => true,
      )
      .then((armFallback) => {
        if (!armFallback) return;
        if (fallbackArmed) return;
        fallbackArmed = true;
        scheduleFallback(() => exit(130), HARD_ABORT_GRACE_MS);
      })
      .catch(() => {});
  };
}
