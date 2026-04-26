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
 *
 * Most behavior is exposed via injectable seams (`io.print`, `now`,
 * `runtimeFactory`) so tests can drive a multi-cycle run without
 * spawning real Claude Code subprocesses or printing to the user's
 * terminal.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PROMPT_FILES } from "../agent-runtime/default-prompts.js";
import { type AgentRuntime, createClaudeCliRuntime } from "../agent-runtime/runtime.js";
import { type AgentRole, defaultRetrospectorGlobs } from "../agent-runtime/toolset.js";
import { isCleanWorkingTree, verifyOnBranch } from "../git/branch.js";
import { getCurrentCommitHash, resetToCommit } from "../git/checkpoint.js";
import { runCycle } from "../orchestrator/run-cycle.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { acquireLock, type LockData, LockHeldError, releaseLock } from "../persistence/lockfile.js";
import { appendCycleEntry } from "../persistence/log-writer.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";

export interface RunCommandOptions {
  cwd: string;
  tag?: string;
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
}

export interface SignalHandlers {
  onSignal: (signal: NodeJS.Signals) => Promise<void>;
}

export type RunCommandExit =
  | { kind: "ok"; cyclesRan: number }
  | { kind: "lock-held"; reason: string }
  | { kind: "branch-error"; reason: string }
  | { kind: "dirty-tree"; reason: string }
  | { kind: "config-error"; reason: string }
  | { kind: "stopped"; reason: string; cyclesRan: number };

export async function runCommand(
  opts: RunCommandOptions,
  io: RunCommandIO,
): Promise<RunCommandExit> {
  const tag = opts.tag ?? DEFAULT_TAG;
  const branch = `evolving/${tag}`;
  const paths = resolveTagPaths(opts.cwd, tag);
  const configPath = join(opts.cwd, "evolving.config.json");

  // Pre-flight: branch + clean tree per spec §8.
  try {
    await verifyOnBranch(opts.cwd, branch);
  } catch (err) {
    return { kind: "branch-error", reason: (err as Error).message };
  }
  if (!(await isCleanWorkingTree(opts.cwd))) {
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
    return { kind: "config-error", reason: (err as Error).message };
  }

  // Lockfile acquisition.
  const lockData: LockData = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    tag,
  };
  let acquireResult: { warningOnStale: string | null };
  try {
    acquireResult = await acquireLock(paths.lockPath, lockData);
  } catch (err) {
    if (err instanceof LockHeldError) {
      return { kind: "lock-held", reason: err.message };
    }
    throw err;
  }
  if (acquireResult.warningOnStale) io.print(acquireResult.warningOnStale);

  // Signal handlers — capture the current cycle's checkpoint so SIGINT can
  // reset to it. The closure reads `currentCheckpoint` by reference; we
  // initialize it *before* the loop opens and refresh it at the top of
  // every iteration so a signal fired during `loadHistory` (between
  // iterations) still has a valid hash to reset to.
  let currentCheckpoint = await getCurrentCommitHash(opts.cwd);
  let interrupted = false;
  let signalFiring = false;
  const installSignals = io.installSignalHandlers ?? defaultInstallSignalHandlers;
  const removeSignals = installSignals({
    async onSignal(signal) {
      // Re-entrancy guard: an impatient second Ctrl-C would otherwise race
      // a second `git reset --hard` against the first, mid-flight.
      if (signalFiring) return;
      signalFiring = true;
      interrupted = true;
      io.print(`received ${signal}; resetting and releasing lock`);
      try {
        await resetToCommit(opts.cwd, currentCheckpoint);
      } catch (err) {
        io.print(`reset failed: ${(err as Error).message}`);
      }
      await releaseLock(paths.lockPath);
    },
  });

  // Role prompts — read each from disk; fall back to default if missing.
  const rolePrompts = await loadRolePrompts(paths.promptsDir);
  const runtime = io.runtimeFactory ? io.runtimeFactory() : createClaudeCliRuntime();
  const toolsetPaths = {
    logPath: paths.logPath,
    retrospectorReadGlobs: defaultRetrospectorGlobs(tag),
  };

  // Loop.
  let cyclesRan = 0;
  let consecutiveNonKeep = 0;
  let lifetimeTokens = 0;
  let exit: RunCommandExit = { kind: "ok", cyclesRan: 0 };

  try {
    while (!interrupted) {
      const loaded = await loadHistory(paths.logPath);
      const history = loaded.entries;
      if (loaded.malformedSkipped > 0) {
        io.print(`history: skipped ${loaded.malformedSkipped} malformed line(s)`);
      }
      const cycleNumber = (history[history.length - 1]?.cycle ?? 0) + 1;

      currentCheckpoint = await getCurrentCommitHash(opts.cwd);

      const entry = await runCycle({
        cwd: opts.cwd,
        config,
        cycleNumber,
        history,
        runtime,
        rolePrompts,
        toolsetPaths,
        onMetricResult: (phase, event) => {
          // Skip the success and the skipped-by-sampling cases — both are
          // expected. Surface anything that signals a misconfigured metric so
          // the user notices before relying on the (silent) `null` endpoint.
          if (event.reason === null || event.reason === "skipped") return;
          io.print(`metric ${event.name} (${phase}): ${event.reason}`);
        },
      });

      await appendCycleEntry(paths.logPath, entry);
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
    if (exit.kind === "ok") exit = { kind: "ok", cyclesRan };
  } finally {
    // Order matters: release the lock BEFORE removing the signal handlers.
    // If a SIGINT fires in the gap between `removeSignals()` and the OS
    // delivering the default exit, no handler runs and the lock stays
    // behind. Releasing first means the lock is gone in either case.
    await releaseLock(paths.lockPath);
    removeSignals();
  }

  return exit;
}

async function loadRolePrompts(promptsDir: string): Promise<Record<AgentRole, string>> {
  const result: Record<AgentRole, string> = {
    scout: "",
    worker: "",
    gatekeeper: "",
    retrospector: "",
  };
  const map: Array<[AgentRole, string]> = [
    ["scout", "scout.md"],
    ["worker", "worker.md"],
    ["gatekeeper", "gatekeeper.md"],
    ["retrospector", "retrospector.md"],
  ];
  for (const [role, filename] of map) {
    try {
      result[role] = await readFile(join(promptsDir, filename), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // Missing file → fall back to the bundled default. `evolving init`
      // scaffolds these on first run; this fallback covers a half-init'd
      // setup or a deleted file.
      result[role] = PROMPT_FILES[filename as keyof typeof PROMPT_FILES] ?? "";
    }
  }
  return result;
}

function formatCycleSummary(entry: {
  cycle: number;
  status: string;
  duration_s: number;
  tokens: { scout: number; worker: number; gatekeeper: number };
}): string {
  const tok = entry.tokens.scout + entry.tokens.worker + entry.tokens.gatekeeper;
  const sec = entry.duration_s.toFixed(1);
  return `cycle ${entry.cycle}: ${entry.status} · ${sec}s · ${tok} tokens`;
}

function defaultInstallSignalHandlers(handlers: SignalHandlers): () => void {
  const onSignal = makeProcessSignalHandler(handlers);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

/**
 * Builds the `process.on(SIGINT, ...)` listener for production. Exported
 * so a test can exercise the closure body (run cleanup, then exit 130)
 * without actually killing the test runner — pass a fake `exit` that
 * records the call instead of calling `process.exit`.
 *
 * The `.finally` is load-bearing: an exception in the cleanup path (e.g.
 * EACCES on `releaseLock`) must still exit 130 so the process doesn't
 * hang in the signal handler.
 */
export function makeProcessSignalHandler(
  handlers: SignalHandlers,
  exit: (code: number) => void = (c) => process.exit(c),
): (signal: NodeJS.Signals) => void {
  return (signal: NodeJS.Signals) => {
    // `.catch(() => {})` swallows a cleanup rejection; `.finally` runs the
    // exit regardless. In production the rejection didn't matter because
    // exit(130) killed the process anyway, but a leaked unhandled rejection
    // is a footgun for tests and any future caller that injects a non-fatal
    // exit. Be explicit: best-effort cleanup, then always exit.
    handlers
      .onSignal(signal)
      .catch(() => {})
      .finally(() => exit(130));
  };
}
