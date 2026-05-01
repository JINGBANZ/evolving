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
 *     Falls back to the legacy `--tag` layout for projects that never
 *     `evolving init`-ed under the worktree-sandbox model — Task 33
 *     deletes the legacy path once the migration is complete.
 *
 * Most behavior is exposed via injectable seams (`io.print`, `now`,
 * `runtimeFactory`) so tests can drive a multi-cycle run without
 * spawning real Claude Code subprocesses or printing to the user's
 * terminal.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROMPT_FILES } from "../agent-runtime/default-prompts.js";
import { type AgentRuntime, runtimeFromConfig } from "../agent-runtime/runtime.js";
import { type AgentRole, defaultRetrospectorGlobs } from "../agent-runtime/toolset.js";
import { isCleanWorkingTree, verifyOnBranch } from "../git/branch.js";
import { getCurrentCommitHash, resetToCommit } from "../git/checkpoint.js";
import { runCycle } from "../orchestrator/run-cycle.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { acquireLock, type LockData, LockHeldError, releaseLock } from "../persistence/lockfile.js";
import { appendCycleEntry } from "../persistence/log-writer.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import { createSandboxManager, type SandboxManager } from "../sandbox/manager.js";
import { buildSandboxProfile } from "../sandbox/profile.js";

export interface RunCommandOptions {
  cwd: string;
  /**
   * Legacy selector. When `--run`/`--label` are absent and `--tag` is
   * present, the command operates on the legacy `.evolving/<tag>/` layout
   * (see {@link resolveTagPaths}). Task 33 removes this entirely.
   */
  tag?: string;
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
  network: "allow" | "deny";
  envPassthrough: readonly string[];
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
  | { kind: "stopped"; reason: string; cyclesRan: number }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

/**
 * Resolution table for `--run` / `--label` / `--tag` / no-selector:
 *
 *   --run <id>          → resolveRun({runId})  ─→ ok | not-found | ambiguous
 *   --label <name>      → resolveRun({label})  ─→ ok | not-found | ambiguous
 *   --tag <name>        → legacy tag-paths layout (Task 33 removes)
 *   (none of the above) → resolveRun({})       ─→ ok    : new run path
 *                                                 not-found ("no runs"): legacy main
 *                                                 ambiguous: ambiguous exit
 *
 * The strangler fall-back to legacy main when zero runs exist keeps
 * pre-worktree-sandbox repos working without forcing a re-init. New
 * post-init repos get the run path automatically.
 */
type Layout =
  | {
      kind: "run";
      runId: string;
      branch: string;
      logPath: string;
      lockPath: string;
      promptsDir: string;
      worktreeRoot: string;
      lastInstall: string;
      retrospectorReadGlobs: readonly string[];
    }
  | {
      kind: "tag";
      tag: string;
      branch: string;
      logPath: string;
      lockPath: string;
      promptsDir: string;
      retrospectorReadGlobs: readonly string[];
    };

async function resolveLayout(
  opts: RunCommandOptions,
): Promise<
  | { kind: "ok"; layout: Layout }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const wantsRunPath = opts.run !== undefined || opts.label !== undefined;
  const wantsLegacyTag = !wantsRunPath && opts.tag !== undefined;

  if (wantsLegacyTag) {
    return { kind: "ok", layout: tagLayout(opts.cwd, opts.tag ?? DEFAULT_TAG) };
  }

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
  // not-found. With no selector, this means "no runs exist" — fall back
  // to legacy main for projects that haven't migrated to worktree runs.
  // With an explicit selector, surface the not-found error.
  if (!wantsRunPath) {
    return { kind: "ok", layout: tagLayout(opts.cwd, DEFAULT_TAG) };
  }
  return { kind: "not-found", reason: result.reason };
}

function tagLayout(cwd: string, tag: string): Extract<Layout, { kind: "tag" }> {
  const paths = resolveTagPaths(cwd, tag);
  return {
    kind: "tag",
    tag,
    branch: `evolving/${tag}`,
    logPath: paths.logPath,
    lockPath: paths.lockPath,
    promptsDir: paths.promptsDir,
    retrospectorReadGlobs: defaultRetrospectorGlobs(tag),
  };
}

function runLayout(cwd: string, runId: string): Extract<Layout, { kind: "run" }> {
  const paths = resolveRunPaths(cwd, runId);
  return {
    kind: "run",
    runId,
    // The legacy `evolving/<runId>` branch is still the per-run branch
    // name. Init creates and checks it out; run verifies we're on it.
    branch: `evolving/${runId}`,
    logPath: paths.logFile,
    lockPath: paths.lockFile,
    promptsDir: paths.promptsDir,
    worktreeRoot: paths.worktreeDir,
    lastInstall: paths.lastInstall,
    // Retrospector reads from the shared `.evolving/prompts/` dir under
    // the run-path layout — prompts are run-independent (spec §11).
    retrospectorReadGlobs: [".evolving/prompts/*.md"],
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
  const configPath = join(opts.cwd, "evolving.config.json");
  // The cycle operates inside the worktree under the run-path layout; the
  // legacy tag-path layout still runs against the user's checkout (opts.cwd).
  // Branch verification + clean-tree check use the same dir so we don't
  // accept a half-mutated state when the two diverge.
  const cycleCwd = layout.kind === "run" ? layout.worktreeRoot : opts.cwd;

  // Pre-flight: branch + clean tree per spec §8.
  try {
    await verifyOnBranch(cycleCwd, layout.branch);
  } catch (err) {
    return { kind: "branch-error", reason: (err as Error).message };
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
    return { kind: "config-error", reason: (err as Error).message };
  }

  // Lockfile acquisition.
  const lockTag = layout.kind === "run" ? layout.runId : layout.tag;
  const lockData: LockData = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    tag: lockTag,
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

  // Signal handlers — capture the current cycle's checkpoint so SIGINT can
  // reset to it. The closure reads `currentCheckpoint` by reference; we
  // initialize it *before* the loop opens and refresh it at the top of
  // every iteration so a signal fired during `loadHistory` (between
  // iterations) still has a valid hash to reset to.
  let currentCheckpoint = await getCurrentCommitHash(cycleCwd);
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
        await resetToCommit(cycleCwd, currentCheckpoint);
      } catch (err) {
        io.print(`reset failed: ${(err as Error).message}`);
      }
      await releaseLock(layout.lockPath);
    },
  });

  // Role prompts — read each from disk; fall back to default if missing.
  const rolePrompts = await loadRolePrompts(layout.promptsDir);
  const runtime = io.runtimeFactory ? io.runtimeFactory() : runtimeFromConfig(config);
  const toolsetPaths = {
    logPath: layout.logPath,
    retrospectorReadGlobs: layout.retrospectorReadGlobs,
  };

  // Per-run sandbox: build once, reuse across cycles. The legacy `--tag`
  // layout still needs a sandbox (the Worker's runCommand routes through
  // it); we synthesize a runId-shaped value from the tag so the profile's
  // per-worktree paths are stable strings.
  const sandboxFactory = io.sandboxFactory ?? defaultSandboxFactory;
  const network = config.runtime.network ?? "allow";
  const envPassthrough = config.runtime.env?.passthrough ?? [];
  const sandbox =
    layout.kind === "run"
      ? sandboxFactory({
          userRepoRoot: opts.cwd,
          worktreeRoot: layout.worktreeRoot,
          runId: layout.runId,
          network,
          envPassthrough,
        })
      : sandboxFactory({
          userRepoRoot: opts.cwd,
          worktreeRoot: opts.cwd,
          runId: `tag-${layout.tag}`,
          network,
          envPassthrough,
        });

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

      currentCheckpoint = await getCurrentCommitHash(cycleCwd);

      const entry = await runCycle({
        cwd: cycleCwd,
        config,
        cycleNumber,
        history,
        runtime,
        rolePrompts,
        toolsetPaths,
        sandbox,
        ...(layout.kind === "run"
          ? {
              runId: layout.runId,
              worktreeRoot: layout.worktreeRoot,
              lastInstallStamp: layout.lastInstall,
            }
          : {}),
        onMetricResult: (phase, event) => {
          // Skip the success and the skipped-by-sampling cases — both are
          // expected. Surface anything that signals a misconfigured metric so
          // the user notices before relying on the (silent) `null` endpoint.
          if (event.reason === null || event.reason === "skipped") return;
          io.print(`metric ${event.name} (${phase}): ${event.reason}`);
        },
      });

      await appendCycleEntry(layout.logPath, entry);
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
    await releaseLock(layout.lockPath);
    removeSignals();
  }

  return exit;
}

const defaultSandboxFactory = (args: SandboxFactoryArgs): SandboxManager => {
  const profile = buildSandboxProfile({
    userRepoRoot: args.userRepoRoot,
    worktreeRoot: args.worktreeRoot,
    runId: args.runId,
    network: args.network,
    envPassthrough: [...args.envPassthrough],
    homePath: homedir(),
  });
  return createSandboxManager({ profile });
};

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
