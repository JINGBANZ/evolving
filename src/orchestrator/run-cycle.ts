/**
 * The cycle loop. Wires the primitives in `src/agent-runtime/`,
 * `src/orchestrator/`, `src/git/`, and `src/diff-classifier/` per spec §6:
 *
 *   1. Capture the git checkpoint at HEAD.
 *   2. Run baseline tests + baseline scalar metrics + built-in LOC.
 *   3. If coverage < threshold, inject a hard "pick a test task" constraint
 *      into the Scout's input.
 *   4. Run the Scout. On `idle` → log idle and return.
 *   5. Run the Worker. The Worker creates the commit via its tools; we
 *      read HEAD after for the diff.
 *   6. Run post-work tests + post-work scalar metrics + post-work LOC.
 *   7. Run the diff classifier on the checkpoint→HEAD range.
 *   8. Run the Gatekeeper.
 *   9. On `keep` → log keep. On `discard` → reset to checkpoint, log discard.
 *      Any phase failure (schema, runtime, exception) → reset, log a
 *      failure-origin discard (a typed `code`; formerly a `crash`). See ADR 032.
 *
 * The function is **pure-ish**: it consumes externalized deps (runtime,
 * config, history, paths) and returns the assembled `CycleEntry` it
 * produced. The caller (CLI / `evolving run`) is responsible for the
 * outer-loop concerns: lockfile lifecycle, signal handlers, log-writer
 * persistence, history reload, and per-cycle wall-clock cap. Keeping
 * those at the caller layer means `runCycle` stays testable end-to-end
 * with all I/O mocked.
 *
 * **Cumulative token cap.** Spec §10 / `safety.maxTokensPerCycle` is
 * enforced here, evaluated after each agent phase returns. If the
 * running total exceeds the cap, the cycle resolves as a failure-origin
 * discard (`code: "token_budget_exhausted"`) with `phase` set to whichever
 * phase just put it over the line.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type CrashCause, synthesizeCrashLearnings } from "../agent-runtime/crash-learnings.js";
import { summarizeHistory } from "../agent-runtime/history.js";
import {
  type RunAgentBase,
  runGatekeeper,
  runScout,
  runWorker,
} from "../agent-runtime/run-agent.js";
import type { AgentRuntime } from "../agent-runtime/runtime.js";
import type { AgentActivityEvent, AgentRole } from "../agent-runtime/types.js";
import { classifyDiff } from "../diff-classifier/index.js";
import {
  cleanWorktree,
  getCurrentCommitHash,
  getDirtyPathsAtHead,
  resetToCommit,
} from "../git/checkpoint.js";
import { getGitDiffSummary } from "../git/diff-summary.js";
import { runGit } from "../git/run-git.js";
import { BareRepoPlantError, scrubBareRepoPlants } from "../git/worktree.js";
import { createSandboxManager, type SandboxManager } from "../sandbox/manager.js";
import { buildSandboxProfile } from "../sandbox/profile.js";
import { parseAsrtEvent, summarizeViolations } from "../sandbox/violations.js";
import { type Config, getTestFilePatterns } from "../schema/config.js";
import type {
  CycleEntry,
  CyclePhase,
  DiffStats,
  DiscardCode,
  DiscardEntry,
  IdleEntry,
  KeepEntry,
  ScalarStats,
  TestSnapshot,
  ViolationSummary,
} from "../schema/log-entry.js";
import type { TestResult } from "../schema/test-result.js";
import { errorMessage } from "../util/errors.js";
import { summarize } from "../util/strings.js";
import { runBuiltinLoc } from "./builtin-metrics.js";
import type { CarriedBaseline } from "./carried-baseline.js";
import {
  type MetricResultEvent,
  type MetricSnapshot,
  mergeScalarStats,
  runMetrics,
} from "./metrics-runner.js";
import { runTests } from "./test-runner.js";

export interface CycleDeps {
  cwd: string;
  config: Config;
  cycleNumber: number;
  /** Prior cycle entries, ascending. Used for history summarization. */
  history: readonly CycleEntry[];
  runtime: AgentRuntime;
  rolePrompts: Record<AgentRole, string>;
  /**
   * Absolute path to the per-run `evolving.log.jsonl`. Forwarded to
   * {@link RunAgentBase.logPath} so the claude-code adapter can widen
   * `sandbox.filesystem.allowRead` for the Retrospector.
   */
  logPath: string;
  /**
   * Absolute path to the shared per-phase skills root (`.evolving/skills/`).
   * Forwarded to {@link RunAgentBase.skillsBaseDir}; `runAgent` derives the
   * per-phase subdir and the adapter maps it to its native skill discovery.
   * Optional so tests that don't exercise skills can omit it. See `wiki/skills.md`.
   */
  skillsDir?: string;
  /**
   * Run identifier passed to {@link scrubBareRepoPlants}. Required when
   * `worktreeRoot` is supplied — the scrub validates that the worktree's
   * `.git` pointer file targets `<repoRoot>/.git/worktrees/<runId>`.
   */
  runId?: string;
  /**
   * The git worktree the cycle operates inside. When supplied, the cycle
   * scrubs bare-repo plants on entry (preflight) and before every
   * orchestrator-side git invocation. When absent, scrubs are skipped —
   * the shape used by tests that drive the cycle against a plain git
   * repo at `cwd`.
   */
  worktreeRoot?: string;
  /**
   * Path to the per-run install-stamp file. Holds the SHA-256 of the
   * project's `setup.markerFile` at the last successful install. The cycle
   * compares current marker contents against this stamp to decide whether
   * `setup.command` needs to re-run.
   */
  lastInstallStamp?: string;
  /**
   * Pre-built {@link SandboxManager} override. Production callers leave this
   * unset — the cycle constructs a sandbox from `config.runtime` and the
   * worktree paths. Tests inject a fake to assert on `setup.command` spawn
   * arguments without exercising ASRT.
   */
  sandbox?: SandboxManager;
  /**
   * Per-run violations directory: `<runDir>/violations/`. When supplied, the
   * cycle writes the raw ASRT event log for this cycle to
   * `<violationsDir>/<cycleNumber>.jsonl` and populates the persisted log
   * entry's `violations` summary (spec §5 / §11). Optional so tests that
   * don't exercise the persistence side can omit it.
   */
  violationsDir?: string;
  /**
   * Optional logging hook for metric evaluation. Called once per metric per
   * sample (baseline + post-work) with the value + reason for any null.
   * Enables `evolving run` to surface "metric is misconfigured" vs
   * "metric was skipped this cycle" without re-deriving from log entries.
   */
  onMetricResult?: (phase: "baseline" | "postWork", event: MetricResultEvent) => void;
  /**
   * Optional progress hook fired at every phase transition. Lets the CLI
   * stream "→ scout", "→ worker", etc. so the user sees what's happening
   * during the many-minute agent calls instead of staring at a frozen
   * terminal until the cycle finishes.
   */
  onPhase?: (phase: CyclePhase) => void;
  /**
   * Optional real-time activity hook fired during agent runs (Scout,
   * Worker, Gatekeeper, Retrospector). Carries the current phase so the
   * CLI can attribute each line to the phase that produced it without
   * separately tracking state. Only emitted by adapters whose host
   * surfaces an intermediate event stream (currently `claude-code`).
   */
  onActivity?: (
    phase: "scout" | "worker" | "gatekeeper" | "retrospector",
    event: AgentActivityEvent,
  ) => void;
  /**
   * Optional caller-owned AbortSignal. Forwarded into every agent runtime
   * call (Scout / Worker / Gatekeeper / Retrospector) via {@link RunAgentBase}.
   * When the signal fires mid-phase, the adapter returns `status: "aborted"`,
   * `runAgent` surfaces it as `{ kind: "aborted" }`, and the cycle
   * short-circuits: skip remaining phases (no Gatekeeper if Worker aborted,
   * no Worker if Scout aborted), do not commit, and return an `IdleEntry`
   * tagged with an "interrupted" learnings string (see {@link interruptedEntryOf}
   * for status-choice rationale).
   *
   * The cycle does NOT call `gitResetTo(checkpoint)` on the abort path —
   * that's the SIGINT handler's job (M1.4, gated on hard-abort). Any
   * uncommitted Worker changes are left in place; the caller's reset
   * cleans them up.
   */
  signal?: AbortSignal;
  /**
   * Measurement carried from the previous cycle. When its `commit` equals
   * this cycle's checkpoint and no reinstall ran this cycle, the baseline
   * phase reuses it (tests + LOC + per-metric) instead of re-running the
   * suite. Absent on the first cycle unless the caller seeds it from the
   * run-start preflight.
   */
  carriedBaseline?: CarriedBaseline;
  /**
   * Fired at most once per cycle with the measurement that should seed the
   * NEXT cycle. Wired in Task 5.
   */
  onBaselineCaptured?: (next: CarriedBaseline) => void;
}

/** Wall-clock cap on `setup.command`. Generous because cold installs can be slow. */
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Take a baseline snapshot of the sandbox's violation count so the cycle
 * can compute the delta of events ASRT recorded during this cycle. Returns
 * the count *before* the cycle starts; the resolver subtracts it from the
 * post-cycle count to read just this cycle's events.
 *
 * Duck-type-tolerant: returns 0 when the injected store does not expose
 * `getCount` / `getViolations` — test fakes legitimately omit them.
 */
export function snapshotViolationBaseline(sandbox: SandboxManager): number {
  try {
    const store = sandbox.violations() as unknown as { getCount?: () => number };
    if (typeof store?.getCount !== "function") return 0;
    return store.getCount();
  } catch {
    return 0;
  }
}

interface ViolationStoreShape {
  getCount?: () => number;
  getViolations?: () => Array<{
    line: string;
    command?: string;
    encodedCommand?: string;
    timestamp: Date | string;
  }>;
}

/**
 * Read the events emitted during this cycle, persist them as one JSONL
 * file under `<violationsDir>/<cycle>.jsonl` (spec §11), and return a
 * `ViolationSummary` for `CycleEntry.violations` (spec §5). Raw ASRT
 * events are parsed via {@link parseAsrtEvent} and the summary is built
 * by {@link summarizeViolations} so the credential-root collapse logic
 * (`~/.ssh/`, `~/.aws/`, `~/.config/gh/`) lives in one place. Returns
 * `undefined` when no violations occurred (or when the injected store
 * doesn't implement the expected methods, as test fakes deliberately
 * don't), so the entry can omit the optional field.
 */
export function resolveViolations(
  sandbox: SandboxManager,
  baselineCount: number,
  cycleNumber: number,
  violationsDir: string | undefined,
): ViolationSummary | undefined {
  let store: ViolationStoreShape;
  try {
    store = sandbox.violations() as unknown as ViolationStoreShape;
  } catch {
    return undefined;
  }
  if (typeof store?.getCount !== "function" || typeof store?.getViolations !== "function") {
    return undefined;
  }
  const total = store.getCount() - baselineCount;
  if (total <= 0) return undefined;
  // ASRT's store is a tail; `getViolations()` returns the most recent
  // events first. We slice out exactly this cycle's contribution.
  const all = store.getViolations();
  const events = all.slice(0, total);

  if (violationsDir) {
    try {
      mkdirSync(violationsDir, { recursive: true });
      const path = join(violationsDir, `${cycleNumber}.jsonl`);
      const lines = events.map((e) =>
        JSON.stringify({
          timestamp: e.timestamp instanceof Date ? e.timestamp.toISOString() : String(e.timestamp),
          line: e.line,
          ...(e.command ? { command: e.command } : {}),
          ...(e.encodedCommand ? { encodedCommand: e.encodedCommand } : {}),
        }),
      );
      appendFileSync(path, `${lines.join("\n")}\n`);
    } catch {
      // Best-effort persistence — never fail a cycle for an observability
      // write. The summary still flows into the log entry.
    }
  }

  const parsed = events.map((e) => parseAsrtEvent(e));
  return summarizeViolations(parsed, { homePath: homedir() });
}

export async function runCycle(deps: CycleDeps): Promise<CycleEntry> {
  const startedAt = Date.now();
  const tokenTotals = { scout: 0, worker: 0, gatekeeper: 0 };
  // The preflight phase runs before checkpoint capture: a planted `HEAD`
  // file at the worktree root would let the very next `git rev-parse` be
  // misinterpreted, so the scrub gates everything that follows.
  let phase: CyclePhase = "preflight";
  deps.onPhase?.(phase);
  let task: string | null = null;
  let baselineSnap: TestSnapshot | undefined;
  let postWorkSnap: TestSnapshot | undefined;
  let reinstalledThisCycle = false;
  let nextCarry: CarriedBaseline | undefined;
  // One sandbox per cycle — shared by `runTests` (baseline + post-work) and
  // by the Worker's `runCommand` via `baseRunDeps`. ASRT initializes lazily
  // on first `spawn`, so constructing it up-front is free.
  const sandbox = deps.sandbox ?? buildCycleSandbox(deps);
  // Capture the violation-store count *before* the cycle's first spawn so
  // we can compute exactly this cycle's events at every return site below.
  // ASRT's store is process-global (singleton); the delta is what's ours.
  const violationsBaseline = snapshotViolationBaseline(sandbox);
  const finalizeViolations = (): ViolationSummary | undefined =>
    resolveViolations(sandbox, violationsBaseline, deps.cycleNumber, deps.violationsDir);

  // Pre-aborted short-circuit: if the caller already aborted before runCycle
  // was even entered (e.g. the SIGINT handler fired between two cycles in
  // the outer loop), skip every phase — including baseline tests + metrics
  // — and return the interrupted idle entry directly. Without this, the
  // sandbox's own pre-abort short-circuit (M1.3) would make baseline tests
  // return `timedOut: true` and the cycle would resolve as a failure-origin
  // discard at `baseline`, which mischaracterizes the user's cancellation as a
  // baseline failure. The phase name embedded in the learnings ("scout")
  // matches the convention used for in-flight abort short-circuits — the
  // next phase that *would have* observed the abort.
  if (deps.signal?.aborted) {
    return interruptedEntryOf(deps, "scout", startedAt, tokenTotals, undefined, undefined);
  }

  let checkpoint: string;
  try {
    // Preflight scrub before any I/O. A `BareRepoPlantError` here means a
    // previous cycle (or a malicious checked-in file) wired the worktree
    // to look like a bare repo or smuggled an out-of-tree symlink — refuse
    // to proceed before the orchestrator's git invocations get reinterpreted.
    await scrubIfWorktree(deps);
    checkpoint = await getCurrentCommitHash(deps.cwd);
    // Reset AND clean to the checkpoint so every cycle starts from a pristine
    // tree, no matter how the previous one ended. `resetToCommit` reverts
    // tracked files; `cleanIfWorktree` (managed worktree only) then wipes
    // untracked residue — a prior cycle's uncommitted Worker writes, or files
    // a post-work test/metric command left behind on a keep/discard. This is
    // the single chokepoint that holds the "clean tree before every cycle"
    // invariant and stops orphans from accumulating (ADR 028). It is NOT run
    // against a user's own checkout, where untracked files are their scratch.
    await resetToCommit(deps.cwd, checkpoint);
    await cleanIfWorktree(deps);
  } catch (err) {
    // Pre-checkpoint failure — nothing to reset, no tests captured. The
    // `BareRepoPlantError` is the load-bearing case here; surface it as a
    // preflight crash with the plant path in the error message.
    return failureDiscardFromException(deps, {
      phase,
      err,
      startedAt,
      tokenTotals,
      task: null,
      baselineSnap: undefined,
      postWorkSnap: undefined,
      violations: finalizeViolations(),
    });
  }

  try {
    // ----- Setup-staleness phase --------------------------------------
    phase = "setup";
    deps.onPhase?.(phase);
    if (await needsReinstall(deps)) {
      const r = await sandbox.spawn({
        command: deps.config.setup?.command ?? "",
        cwd: deps.cwd,
        timeoutMs: SETUP_TIMEOUT_MS,
        signal: deps.signal,
      });
      // Caller-driven abort short-circuits before the timeout / non-zero
      // diagnostics so a user Ctrl+C in the middle of `setup.command`
      // surfaces as an interrupted cycle, not a misleading "setup timed
      // out after 900000ms" crash.
      if (r.aborted) {
        return interruptedEntryOf(
          deps,
          "scout",
          startedAt,
          tokenTotals,
          baselineSnap,
          finalizeViolations(),
        );
      }
      if (r.timedOut) {
        throw new Error(`setup command timed out after ${SETUP_TIMEOUT_MS}ms`);
      }
      if (r.exitCode !== 0) {
        throw new Error(
          `setup failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).slice(0, 200)}`,
        );
      }
      await updateLastInstallStamp(deps);
      reinstalledThisCycle = true;
    }

    // ----- Baseline tests + metrics ------------------------------------
    phase = "baseline";
    deps.onPhase?.(phase);
    // Reuse the carried measurement when the tree is provably unchanged:
    // same checkpoint commit, and no reinstall ran this cycle (a reinstall
    // can change LOC / metric outputs without a commit). When reusable, we
    // skip the suite entirely and adopt the carried tests/metrics/LOC.
    const carried = deps.carriedBaseline;
    const canReuseBaseline =
      carried !== undefined && carried.commit === checkpoint && !reinstalledThisCycle;
    const reusable = canReuseBaseline ? carried : undefined;

    const baseline: TestResult & { aborted: boolean } = reusable
      ? // reusable.tests is a TestResult (no `aborted` field); add it explicitly.
        { ...reusable.tests, aborted: false }
      : await runTests({
          cwd: deps.cwd,
          command: deps.config.testing.command,
          sandbox,
          signal: deps.signal,
        });
    // Treat a sandbox-aborted baseline as user-cancellation, not a runtime
    // crash. Otherwise a Ctrl+C during baseline tests would surface as
    // `phase: "baseline"` + a misleading "timed out" error string.
    if (baseline.aborted) {
      return interruptedEntryOf(
        deps,
        "scout",
        startedAt,
        tokenTotals,
        undefined,
        finalizeViolations(),
      );
    }
    baselineSnap = toSnapshot(baseline);
    // A non-zero baseline that produced NO parsed passes means the suite
    // could not run at all (syntax error, missing dep, runner crash) — a
    // genuine error, not a climbable state. A non-zero baseline that DID
    // run (`passed > 0`) is a red-but-runnable tree: don't fail, enter
    // climb-toward-green (the Scout constraint below steers toward fixing
    // it; M4's regression gate keeps only non-worsening cycles). See ADR 030.
    if (!baseline.success && baseline.passed === 0) {
      return failureDiscard(deps, {
        phase: "baseline",
        cause: { kind: "runtime_error", message: summarize(baseline.raw, 200) },
        startedAt,
        tokenTotals,
        task: null,
        baselineSnap,
        postWorkSnap: undefined,
        violations: finalizeViolations(),
      });
    }
    const baselineMetrics = await runMetrics({
      cwd: deps.cwd,
      cycleNumber: deps.cycleNumber,
      metrics: deps.config.metrics,
      sandbox,
      signal: deps.signal,
      reuse: reusable ? { snapshot: reusable.metrics, valid: true } : undefined,
      onResult: (event) => deps.onMetricResult?.("baseline", event),
    });
    const baselineLocValue = reusable
      ? reusable.loc
      : (await runBuiltinLoc({ cwd: deps.cwd })).value;

    // Default forward: this cycle's baseline describes the checkpoint tree,
    // which survives every non-keep outcome (Gatekeeper discard / idle /
    // failure-after-baseline). The keep path overrides this below.
    const { aborted: _baselineAborted, ...baselineTestResult } = baseline;
    nextCarry = {
      commit: checkpoint,
      tests: baselineTestResult,
      metrics: baselineMetrics,
      loc: baselineLocValue,
    };

    // ----- Scout -------------------------------------------------------
    phase = "scout";
    deps.onPhase?.(phase);
    // Climb-toward-green steering (ADR 030): when the baseline test command
    // exits non-zero but the suite ran, the cycle's top priority is getting
    // it back to a clean exit. It need not finish in one cycle — M4's
    // regression gate keeps incremental progress as long as the verdict
    // doesn't get worse.
    const constraint = baseline.success
      ? null
      : `The test command (\`${deps.config.testing.command}\`) exits non-zero on the baseline tree. Your top priority is a task that gets it back to a clean exit — fix failing tests or restore coverage. You don't have to finish in one cycle; incremental progress toward green is kept.`;
    const base = baseRunDeps(deps, sandbox, () => {
      if (phase === "scout" || phase === "worker" || phase === "gatekeeper") return phase;
      return null;
    });
    const scoutInput = formatScoutInput(deps.config.goal, baseline, constraint);
    const scoutResult = await runScout(base, scoutInput);
    tokenTotals.scout = scoutResult.tokensUsed;

    if (scoutResult.kind === "aborted") {
      // Short-circuit: skip Worker + Gatekeeper, do not commit, do not reset
      // (reset is the SIGINT handler's job — see CycleDeps.signal docstring).
      return interruptedEntryOf(
        deps,
        "scout",
        startedAt,
        tokenTotals,
        baselineSnap,
        finalizeViolations(),
      );
    }
    if (scoutResult.kind !== "ok") {
      return failureDiscardFromAgent(deps, {
        phase: "scout",
        result: scoutResult,
        startedAt,
        tokenTotals,
        task: null,
        baselineSnap,
        postWorkSnap: undefined,
        resolveViolations: finalizeViolations,
      });
    }
    if (scoutResult.output.kind === "idle") {
      return idleEntryOf(
        deps,
        scoutResult.output.learnings,
        startedAt,
        tokenTotals,
        baselineSnap,
        scoutResult.output.confusions,
        finalizeViolations(),
      );
    }
    task = scoutResult.output.what;
    if (overTokenBudget(tokenTotals, deps.config)) {
      return failureDiscard(deps, {
        phase: "scout",
        cause: { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap: undefined,
        violations: finalizeViolations(),
      });
    }

    // ----- Worker ------------------------------------------------------
    phase = "worker";
    deps.onPhase?.(phase);
    // Snapshot dirty paths *before* the Worker runs so the post-commit
    // assertion (below) only flags paths the Worker introduced. Pre-existing
    // dirt — a setup/baseline command's output this cycle, or the user's
    // scratch in a non-isolated run — is exempt. The preflight reset+clean
    // means this is normally empty in the managed worktree.
    const preWorkerDirty = new Set(await getDirtyPathsAtHead(deps.cwd));
    const workerInput = formatWorkerInput(scoutResult.output);
    const workerResult = await runWorker(base, workerInput);
    tokenTotals.worker = workerResult.tokensUsed;
    if (workerResult.kind === "aborted") {
      // Short-circuit: skip Gatekeeper. We leave any uncommitted Worker
      // changes in place — the SIGINT handler (M1.4) owns the reset on
      // the hard-abort path, gated on user intent.
      return interruptedEntryOf(
        deps,
        "worker",
        startedAt,
        tokenTotals,
        baselineSnap,
        finalizeViolations(),
      );
    }
    if (workerResult.kind !== "ok") {
      // The Worker may have committed before failing on its final structured
      // output (schema-fail) or before the runtime tore down (timeout/error).
      // Reset so the orphan commit doesn't carry into the next cycle as the
      // implicit baseline — a kept commit must come from a Gatekeeper "keep".
      return failureDiscardFromAgent(deps, {
        phase: "worker",
        result: workerResult,
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap: undefined,
        resolveViolations: finalizeViolations,
        cleanup: () => safelyScrubThenReset(deps, checkpoint),
      });
    }
    const workerNotes = workerResult.output.notes;
    if (overTokenBudget(tokenTotals, deps.config)) {
      // Same reasoning as the schema/runtime-fail path above.
      await safelyScrubThenReset(deps, checkpoint);
      return failureDiscard(deps, {
        phase: "worker",
        cause: { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap: undefined,
        violations: finalizeViolations(),
      });
    }

    // The Worker is contracted to commit every file it touched. Any dirty
    // path that wasn't dirty before the Worker started is the Worker's
    // responsibility — under-staging (typically `git commit -am` / `git add
    // -u`, which silently drop new files) lands a commit while leaving the new
    // file untracked on disk. Without this check, post-work tests run against
    // the on-disk worktree (so they pass) while the committed tree ships
    // broken imports, and the Gatekeeper would unwittingly `keep` a busted
    // commit. Pre-existing dirt is exempt: in the managed worktree the
    // preflight clean makes `preWorkerDirty` empty save for files a setup or
    // baseline-test command produced this cycle (not the Worker's to commit);
    // in the plain-repo shape it spares the user's scratch. A genuine orphan
    // can't reach here as pre-existing dirt — the preflight clean wiped it, so
    // if the Worker re-creates and under-stages it, it shows up as *new* and
    // is caught (ADR 028).
    //
    // Scrub bare-repo plants before the git status invocation per S-R3-3:
    // a Worker that planted `HEAD`/`objects/` would otherwise make git
    // reinterpret the worktree root.
    await scrubIfWorktree(deps);
    const postWorkerDirty = await getDirtyPathsAtHead(deps.cwd);
    const newDirty = postWorkerDirty.filter((p) => !preWorkerDirty.has(p));
    if (newDirty.length > 0) {
      await safelyScrubThenReset(deps, checkpoint);
      return failureDiscard(deps, {
        phase: "worker",
        cause: {
          kind: "runtime_error",
          message: `Worker commit incomplete: working tree dirty after commit (${newDirty.join("; ")})`,
        },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap: undefined,
        violations: finalizeViolations(),
      });
    }

    // ----- Post-work tests + metrics ----------------------------------
    phase = "test";
    deps.onPhase?.(phase);
    const postWork = await runTests({
      cwd: deps.cwd,
      command: deps.config.testing.command,
      sandbox,
      signal: deps.signal,
    });
    // Aborted post-work tests: same handling as the baseline path — surface
    // as interrupted so the cycle isn't misclassified as a runtime crash.
    if (postWork.aborted) {
      return interruptedEntryOf(
        deps,
        "worker",
        startedAt,
        tokenTotals,
        baselineSnap,
        finalizeViolations(),
      );
    }
    postWorkSnap = toSnapshot(postWork);
    const postWorkMetrics = await runMetrics({
      cwd: deps.cwd,
      cycleNumber: deps.cycleNumber,
      metrics: deps.config.metrics,
      sandbox,
      signal: deps.signal,
      onResult: (event) => deps.onMetricResult?.("postWork", event),
    });
    const postWorkLoc = await runBuiltinLoc({ cwd: deps.cwd });
    const scalarStats = composeScalarStats(
      baselineMetrics,
      postWorkMetrics,
      baselineLocValue,
      postWorkLoc.value,
      deps.config,
    );

    // ----- Diff classification ----------------------------------------
    phase = "diff-classifier";
    deps.onPhase?.(phase);
    // Scrub before every orchestrator-side git invocation: the agent may
    // have planted a bare-repo file during its phase, and the next git
    // call would reinterpret the worktree root if it survived.
    await scrubIfWorktree(deps);
    const testFilePatterns = getTestFilePatterns(deps.config);
    const diffSummary = await getGitDiffSummary({
      cwd: deps.cwd,
      ref: checkpoint,
      testFilePatterns,
    });
    const diffStats = classifyDiff(diffSummary, testFilePatterns);
    await scrubIfWorktree(deps);
    const rawDiff = await runGit(deps.cwd, ["diff", `${checkpoint}..HEAD`]);

    // ----- Gatekeeper -------------------------------------------------
    phase = "gatekeeper";
    deps.onPhase?.(phase);
    const gateInput = formatGatekeeperInput({
      task: scoutResult.output,
      rawDiff,
      diffStats,
      scalarStats,
      workerNotes,
      baseline: baselineSnap,
      postWork: postWorkSnap,
    });
    const gateResult = await runGatekeeper(base, gateInput);
    tokenTotals.gatekeeper = gateResult.tokensUsed;
    if (gateResult.kind === "aborted") {
      // Same short-circuit as the earlier phases — abort doesn't reset.
      // The Worker may have committed; leaving it untouched lets the
      // SIGINT handler decide whether to roll back (hard path) or fold
      // the partial work into a manual review (graceful path).
      return interruptedEntryOf(
        deps,
        "gatekeeper",
        startedAt,
        tokenTotals,
        baselineSnap,
        finalizeViolations(),
      );
    }
    if (gateResult.kind !== "ok") {
      return failureDiscardFromAgent(deps, {
        phase: "gatekeeper",
        result: gateResult,
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap,
        resolveViolations: finalizeViolations,
        cleanup: () => safelyScrubThenReset(deps, checkpoint),
      });
    }
    if (overTokenBudget(tokenTotals, deps.config)) {
      await safelyScrubThenReset(deps, checkpoint);
      return failureDiscard(deps, {
        phase: "gatekeeper",
        cause: { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap,
        violations: finalizeViolations(),
      });
    }

    // ----- Resolution -------------------------------------------------
    const confusionsByPhase = {
      scout: scoutResult.output.confusions,
      worker: workerResult.output.confusions,
      gatekeeper: gateResult.output.confusions,
    };
    // Deterministic regression gate (ADR 030): the test command's exit code
    // is authoritative, so a keep that worsens the verdict relative to the
    // baseline is overridden to discard regardless of the Gatekeeper's
    // judgement — the agent kept exactly this kind of cycle before. Same
    // spirit as the diff classifier (ADR 002): a guard the agent can't talk
    // its way past.
    const regressionReason =
      gateResult.output.status === "keep" ? verdictRegression(baseline, postWork) : null;
    if (gateResult.output.status === "keep" && regressionReason === null) {
      await scrubIfWorktree(deps);
      const finalCommit = await getCurrentCommitHash(deps.cwd);
      const { aborted: _postAborted, ...postWorkTestResult } = postWork;
      nextCarry = {
        commit: finalCommit,
        tests: postWorkTestResult,
        metrics: postWorkMetrics,
        loc: postWorkLoc.value,
      };
      return keepEntryOf(deps, {
        startedAt,
        tokenTotals,
        baselineSnap,
        postWorkSnap,
        confusionsByPhase,
        commit: finalCommit,
        task,
        description: workerNotes,
        diffStats,
        metrics: scalarStats,
        learnings: gateResult.output.learnings,
        violations: finalizeViolations(),
      });
    }
    await scrubIfWorktree(deps);
    await resetToCommit(deps.cwd, checkpoint);
    return discardEntryOf(deps, {
      startedAt,
      tokenTotals,
      baselineSnap,
      postWorkSnap,
      confusionsByPhase,
      task,
      code: regressionReason ? "regression" : "rejected",
      reason: regressionReason ?? gateResult.output.reason,
      diffStats,
      metrics: scalarStats,
      learnings: gateResult.output.learnings,
      violations: finalizeViolations(),
    });
  } catch (err) {
    // Catch-all: any unexpected exception during the loop. Reset so the
    // working tree is clean before the next cycle, then log the failure-origin discard.
    // Skip the scrub-before-reset if the original error was itself a
    // plant detection — repeating it would just throw the same error.
    if (!(err instanceof BareRepoPlantError)) {
      try {
        await scrubIfWorktree(deps);
      } catch {
        // The scrub may itself fail (e.g. agent planted a HEAD between
        // the catch and now). Swallow — `safeReset` is best-effort and
        // leaving the failure-origin discard intact is more useful than masking it.
        // The next cycle's preflight scrub will surface the same plant
        // and resolve as `phase: "preflight"`, so the signal is not lost.
      }
    }
    await safeReset(deps.cwd, checkpoint);
    return failureDiscardFromException(deps, {
      phase,
      err,
      startedAt,
      tokenTotals,
      task,
      baselineSnap,
      postWorkSnap,
      violations: finalizeViolations(),
    });
  } finally {
    // Fired on every return path — including the catch that builds a
    // failure-origin discard, so a failure-after-baseline forwards the baseline
    // for free. When no successful baseline was captured (failure before/at
    // baseline, pre-abort), nextCarry is undefined and nothing is forwarded.
    if (nextCarry) deps.onBaselineCaptured?.(nextCarry);
  }
}

// -------------------------------------------------------------------- //
// Input formatters                                                      //
// -------------------------------------------------------------------- //

function formatScoutInput(goal: string, baseline: TestResult, constraint: string | null): string {
  // The leading `Goal:` + `Baseline test results` markers are a stable
  // contract: tests/orchestrator/run-cycle.test.ts disambiguates Scout
  // vs Gatekeeper calls by sniffing for them. Don't drop the markers
  // without updating that test's `rolePromptForTool` heuristic.
  const parts: string[] = [
    `Goal: ${goal}`,
    "",
    "Baseline test results:",
    `- success: ${baseline.success}`,
    `- passed: ${baseline.passed}`,
    `- failed: ${baseline.failed}`,
    `- skipped: ${baseline.skipped}`,
    `- coverage: ${baseline.coverage}%`,
  ];
  if (constraint) {
    parts.push("");
    parts.push(`HARD CONSTRAINT: ${constraint}`);
  }
  parts.push("", "Pick one task for this cycle and return your output as JSON.");
  return parts.join("\n");
}

function formatWorkerInput(task: {
  what: string;
  why: string;
  where: readonly string[];
  successCriteria: string;
  scopeJustification: string;
}): string {
  return [
    "## Task",
    "",
    `What: ${task.what}`,
    `Why: ${task.why}`,
    `Where: ${task.where.join(", ")}`,
    `Success criterion: ${task.successCriteria}`,
    `Scope: ${task.scopeJustification}`,
    "",
    "Execute the task. Produce exactly one commit. Return your output as JSON.",
  ].join("\n");
}

interface GatekeeperFormatInput {
  task: { what: string; why: string; successCriteria: string };
  rawDiff: string;
  diffStats: DiffStats;
  scalarStats: ScalarStats;
  workerNotes: string;
  baseline: TestSnapshot | undefined;
  postWork: TestSnapshot | undefined;
}

function formatGatekeeperInput(input: GatekeeperFormatInput): string {
  // The leading `## Task under review` marker is the test contract
  // alongside `formatScoutInput`'s — see the note there.
  return [
    "## Task under review",
    `What: ${input.task.what}`,
    `Why: ${input.task.why}`,
    `Success criterion: ${input.task.successCriteria}`,
    "",
    "## Worker notes",
    input.workerNotes || "(empty)",
    "",
    "## Test results",
    `- baseline:  ${snapshotLine(input.baseline)}`,
    `- post-work: ${snapshotLine(input.postWork)}`,
    "",
    "## Diff stats (deterministic classifier output)",
    "```json",
    JSON.stringify(input.diffStats, null, 2),
    "```",
    "",
    "## Scalar metrics",
    "```json",
    JSON.stringify(input.scalarStats, null, 2),
    "```",
    "",
    "## Diff",
    "```diff",
    input.rawDiff || "(empty)",
    "```",
    "",
    "Apply the three-stage evaluation in order. Return your verdict as JSON.",
  ].join("\n");
}

function snapshotLine(snap: TestSnapshot | undefined): string {
  if (!snap) return "(not captured)";
  return `passed=${snap.passed} failed=${snap.failed} coverage=${snap.coverage}%`;
}

// -------------------------------------------------------------------- //
// Result-shape helpers                                                  //
// -------------------------------------------------------------------- //

function baseRunDeps(
  deps: CycleDeps,
  sandbox: SandboxManager,
  /**
   * Returns the agent phase currently in flight, so the per-cycle activity
   * hook can tag each forwarded event with its source role. Read fresh on
   * every event because `runCycle` mutates the closed-over `phase` between
   * Scout/Worker/Gatekeeper calls; capturing by value would mis-attribute.
   */
  getAgentPhase: () => "scout" | "worker" | "gatekeeper" | null,
): RunAgentBase {
  return {
    runtime: deps.runtime,
    config: deps.config,
    rolePrompts: deps.rolePrompts,
    logPath: deps.logPath,
    skillsBaseDir: deps.skillsDir,
    workingDir: deps.cwd,
    preamble: {
      cycleNumber: deps.cycleNumber,
      historySummary: summarizeHistory(deps.history),
    },
    sandbox,
    onActivity: deps.onActivity
      ? (event) => {
          const p = getAgentPhase();
          if (p !== null) deps.onActivity?.(p, event);
        }
      : undefined,
    signal: deps.signal,
  };
}

/**
 * Default per-cycle sandbox builder. Production callers (`cli/run.ts`) always
 * thread a `SandboxManager` they constructed from real `RunPaths`, so this
 * fallback only fires from tests that drive `runCycle` against a plain repo
 * at `cwd` without a separate worktree on disk. In that test shape, `cwd`
 * doubles as both the user-repo root and the worktree root — the sandbox
 * profile's `userRepoRoot === worktreeRoot` codepath is benign because writes
 * to `cwd` are allowed and the per-worktree git plumbing paths under
 * `userGit/worktrees/<runId>/` simply don't exist (deny rules are no-ops).
 *
 * When `deps.worktreeRoot`/`deps.runId` are supplied (the production shape),
 * the profile reflects the real layout. When they're absent, `cwd` is used
 * for both and a synthetic `cycle-N` runId is generated for deny-list path
 * construction (ASRT does not persist this value).
 */
function buildCycleSandbox(deps: CycleDeps): SandboxManager {
  const network = deps.config.runtime.network ?? "allow";
  const envPassthrough = deps.config.runtime.env?.passthrough ?? [];
  const userRepoRoot = deps.worktreeRoot ? dirname(dirname(dirname(deps.worktreeRoot))) : deps.cwd;
  // Test-fallback shape: production callers always supply `deps.sandbox`,
  // so this path is only hit by the cwd-only test fixtures. Synthesize
  // sandbox $HOME / $TMPDIR under `deps.cwd` — they don't need to exist on
  // disk unless the fallback sandbox actually spawns a process that reads
  // them, which the cwd-only tests don't.
  const profile = buildSandboxProfile({
    userRepoRoot,
    worktreeRoot: deps.worktreeRoot ?? deps.cwd,
    runId: deps.runId ?? `cycle-${deps.cycleNumber}`,
    sandboxHome: join(deps.cwd, ".sandbox-home"),
    sandboxTmp: join(deps.cwd, ".sandbox-tmp"),
    network,
    envPassthrough,
    homePath: homedir(),
  });
  return createSandboxManager({ profile });
}

function toSnapshot(r: TestResult): TestSnapshot {
  return { passed: r.passed, failed: r.failed, coverage: r.coverage };
}

/**
 * Baseline-relative regression check (ADR 030). Returns a human-readable
 * reason when the post-work verdict is worse than the baseline, else null.
 *
 * - **Green baseline → red post-work:** any new non-zero exit (a failing
 *   test or a secondary gate like coverage) is a regression. This is the
 *   case that closes the load-history class on a normal repo.
 * - **Red baseline (climbing):** a binary exit code can't localize a finer
 *   coverage regression while the tree is already red, so we gate on the
 *   parsed failed-count delta — a clear test-failure regression still blocks,
 *   but otherwise the cycle is free to make partial progress toward green.
 */
function verdictRegression(baseline: TestResult, postWork: TestResult): string | null {
  if (baseline.success && !postWork.success) {
    return "the test command passed on the baseline tree but exits non-zero after this change";
  }
  if (!baseline.success && postWork.failed > baseline.failed) {
    return `failing tests increased from ${baseline.failed} to ${postWork.failed} relative to the baseline`;
  }
  return null;
}

function composeScalarStats(
  baselineMetrics: MetricSnapshot,
  postWorkMetrics: MetricSnapshot,
  baselineLoc: number | null,
  postWorkLoc: number | null,
  config: Config,
): ScalarStats {
  const out = mergeScalarStats(baselineMetrics, postWorkMetrics, config.metrics);
  // Built-in LOC: observational (no direction). Omitted entirely if both
  // endpoints are null AND no source was on PATH (the "neither tokei nor cloc"
  // case) — we don't pollute the log with a meaningless entry.
  if (baselineLoc !== null || postWorkLoc !== null) {
    out.loc = { baseline: baselineLoc, postWork: postWorkLoc, improved: null };
  }
  return out;
}

function overTokenBudget(
  totals: { scout: number; worker: number; gatekeeper: number },
  config: Config,
): boolean {
  const sum = totals.scout + totals.worker + totals.gatekeeper;
  return sum > config.safety.maxTokensPerCycle;
}

interface BaseEntryFields {
  startedAt: number;
  tokenTotals: { scout: number; worker: number; gatekeeper: number };
  baselineSnap: TestSnapshot | undefined;
  postWorkSnap: TestSnapshot | undefined;
  /**
   * Per-source confusions collected from each agent that ran this cycle.
   * Each bucket is the agent's `confusions` field verbatim — caller
   * passes only what was actually emitted (omit empty buckets). When
   * every bucket is omitted/empty, the field is dropped from the log
   * entry rather than written as `confusions: {}`.
   */
  confusionsByPhase?: {
    scout?: readonly string[];
    worker?: readonly string[];
    gatekeeper?: readonly string[];
  };
  /**
   * Sandbox-violation summary for this cycle; resolved at every return
   * site via `finalizeViolations()`. Undefined when zero violations were
   * recorded — the entry omits the field rather than writing a zero
   * record (spec §5).
   */
  violations?: ViolationSummary | undefined;
}

function commonFields(
  deps: CycleDeps,
  fields: BaseEntryFields,
): {
  cycle: number;
  timestamp: string;
  duration_s: number;
  tokens: { scout: number; worker: number; gatekeeper: number };
  tests?: { baseline?: TestSnapshot; postWork?: TestSnapshot };
  confusions?: { scout?: string[]; worker?: string[]; gatekeeper?: string[] };
  violations?: ViolationSummary;
} {
  const tests =
    fields.baselineSnap || fields.postWorkSnap
      ? {
          ...(fields.baselineSnap ? { baseline: fields.baselineSnap } : {}),
          ...(fields.postWorkSnap ? { postWork: fields.postWorkSnap } : {}),
        }
      : undefined;
  const confusions = packConfusions(fields.confusionsByPhase);
  return {
    cycle: deps.cycleNumber,
    timestamp: new Date().toISOString(),
    duration_s: (Date.now() - fields.startedAt) / 1000,
    tokens: fields.tokenTotals,
    ...(tests ? { tests } : {}),
    ...(confusions ? { confusions } : {}),
    ...(fields.violations ? { violations: fields.violations } : {}),
  };
}

/**
 * Strip empty buckets and drop the whole record when nothing remains.
 * The schema accepts `{}` but writing it would just be noise on the
 * cycle log — better to omit the field entirely.
 */
function packConfusions(
  raw: BaseEntryFields["confusionsByPhase"],
): { scout?: string[]; worker?: string[]; gatekeeper?: string[] } | undefined {
  if (!raw) return undefined;
  const out: { scout?: string[]; worker?: string[]; gatekeeper?: string[] } = {};
  if (raw.scout && raw.scout.length > 0) out.scout = [...raw.scout];
  if (raw.worker && raw.worker.length > 0) out.worker = [...raw.worker];
  if (raw.gatekeeper && raw.gatekeeper.length > 0) out.gatekeeper = [...raw.gatekeeper];
  return Object.keys(out).length > 0 ? out : undefined;
}

function keepEntryOf(
  deps: CycleDeps,
  f: BaseEntryFields & {
    commit: string;
    task: string | null;
    description: string;
    diffStats: DiffStats;
    metrics: ScalarStats;
    learnings: string;
  },
): KeepEntry {
  return {
    ...commonFields(deps, f),
    status: "keep",
    commit: f.commit,
    task: f.task ?? "(unknown)",
    description: f.description || "(none)",
    diffStats: f.diffStats,
    metrics: f.metrics,
    learnings: f.learnings,
  };
}

/**
 * Build a Gatekeeper-path discard — a candidate diff was produced and the
 * Gatekeeper (or the deterministic regression gate) declined to keep it.
 * `code` is `regression` when the ADR-030 gate overrode a keep, else
 * `rejected`. Distinct from {@link failureDiscard}, which logs a cycle that
 * failed before any verdict.
 */
function discardEntryOf(
  deps: CycleDeps,
  f: BaseEntryFields & {
    task: string | null;
    code: Extract<DiscardCode, "rejected" | "regression">;
    reason: string;
    diffStats: DiffStats;
    metrics: ScalarStats;
    learnings: string;
  },
): DiscardEntry {
  return {
    ...commonFields(deps, f),
    status: "discard",
    code: f.code,
    task: f.task ?? "(unknown)",
    reason: f.reason,
    phase: "gatekeeper",
    diffStats: f.diffStats,
    metrics: f.metrics,
    learnings: f.learnings,
  };
}

function idleEntryOf(
  deps: CycleDeps,
  learnings: string,
  startedAt: number,
  tokenTotals: { scout: number; worker: number; gatekeeper: number },
  baselineSnap: TestSnapshot | undefined,
  scoutConfusions: readonly string[] | undefined,
  violations: ViolationSummary | undefined,
): IdleEntry {
  return {
    ...commonFields(deps, {
      startedAt,
      tokenTotals,
      baselineSnap,
      postWorkSnap: undefined,
      confusionsByPhase: scoutConfusions ? { scout: scoutConfusions } : undefined,
      violations,
    }),
    status: "idle",
    learnings,
  };
}

/**
 * Cycle outcome when a caller-supplied AbortSignal fires mid-phase.
 * We reuse the existing `IdleEntry` shape because of the three spec-defined
 * statuses (`keep`, `discard`, `idle`) it's the closest semantic match:
 *   - not a `discard` — abort is a user-initiated stop, not a model/runtime
 *     failure. A failure-origin discard (formerly `crash`) would pollute
 *     failure-`code` clustering, and a Gatekeeper discard implies the Worker
 *     produced a candidate the Gatekeeper rejected (requires `task` + `reason`
 *     + `diffStats` + `metrics`), none of which are guaranteed on the abort path;
 *   - not a `keep` — no Gatekeeper verdict was reached, no commit produced;
 *   - `idle` — "no commit produced, not a model error" matches semantically,
 *     and the schema's required `learnings` field gives us a place to record
 *     "the cycle was interrupted" so a reader can distinguish a true Scout
 *     idle (Scout chose not to act) from an aborted cycle.
 *
 * **Flag for human reviewer:** the spec (wiki/specification.md §5) currently
 * defines `idle` as "Scout returned no task". Stretching it to also cover
 * "caller cancelled before any phase completed" is a contract widening, even
 * if the schema accepts the resulting entry. The alternative — introducing a
 * fifth status (e.g. `"interrupted"`) — needs spec approval per CLAUDE.md's
 * rule against inventing parallel schemas. M1.5 (spec update) should either
 * codify the widened `idle` semantics or add the new status; flagging here
 * so the reviewer can make that call before it lands in the spec.
 */
function interruptedEntryOf(
  deps: CycleDeps,
  /** Which phase observed the abort. Embedded in the learnings string. */
  abortedPhase: "scout" | "worker" | "gatekeeper",
  startedAt: number,
  tokenTotals: { scout: number; worker: number; gatekeeper: number },
  baselineSnap: TestSnapshot | undefined,
  violations: ViolationSummary | undefined,
): IdleEntry {
  return {
    ...commonFields(deps, {
      startedAt,
      tokenTotals,
      baselineSnap,
      postWorkSnap: undefined,
      violations,
    }),
    status: "idle",
    learnings: `cycle interrupted by caller during ${abortedPhase} phase; no commit produced.`,
  };
}

/**
 * Options for {@link failureDiscard}. Extends {@link BaseEntryFields} (the same
 * bundle keep/discard/idle entries carry) with the failure-specific `phase`,
 * `cause`, and `task`. Named fields instead of a positional list so the two
 * adjacent `TestSnapshot` params (`baselineSnap`/`postWorkSnap`) can't be
 * transposed at a call site.
 */
interface FailureDiscardOptions extends BaseEntryFields {
  phase: CyclePhase;
  cause: CrashCause;
  task: string | null;
}

/**
 * Build a failure-origin discard — a cycle that aborted before reaching a
 * Gatekeeper verdict (schema-invalid output, runtime error, stall, timeout,
 * token-budget exhaustion). The typed `code` carries the failure taxonomy the
 * Retrospector clusters on; `reason` holds the human-readable error. There is
 * no diff (the candidate, if any, was reset away), so `diffStats` is omitted,
 * and `task` may be `null` when the failure preceded the Scout. Per ADR 032,
 * these were formerly `crash` entries. Distinct from {@link discardEntryOf},
 * which logs a Gatekeeper rejection.
 */
function failureDiscard(deps: CycleDeps, o: FailureDiscardOptions): DiscardEntry {
  const { code, learnings } = synthesizeCrashLearnings(o.phase, o.cause);
  return {
    ...commonFields(deps, o),
    status: "discard",
    code,
    task: o.task,
    reason: causeToErrorMessage(o.cause, o.phase),
    phase: o.phase,
    learnings,
  };
}

/**
 * Wraps a raw thrown exception into a `runtime_error` cause and builds a
 * failure-origin discard. Used at the two `catch` sites that bubble up
 * unstructured `unknown` values; structured throw points use
 * {@link failureDiscard} directly.
 */
function failureDiscardFromException(
  deps: CycleDeps,
  o: Omit<FailureDiscardOptions, "cause"> & { err: unknown },
): DiscardEntry {
  const { err, ...rest } = o;
  return failureDiscard(deps, {
    ...rest,
    cause: { kind: "runtime_error", message: errorMessage(err) },
  });
}

/** A non-ok `runAgent` result: failed schema validation or runtime teardown. */
type AgentFailureResult =
  | { kind: "schema-failed"; rawOutput: string; zodError: string }
  | {
      kind: "runtime-failed";
      rawOutput: string;
      runtimeStatus: "stalled" | "timeout" | "error";
      previousSchemaError?: string;
    };

/**
 * Options for {@link failureDiscardFromAgent}. Named fields rather than a
 * positional list so the two adjacent `TestSnapshot` params
 * (`baselineSnap`/`postWorkSnap`) can't be transposed at a call site — the same
 * hazard {@link FailureDiscardOptions} guards against. `resolveViolations` is
 * deferred (a thunk, not a value) so the entry can resolve violations *after*
 * `cleanup` runs.
 */
interface FailureDiscardFromAgentOptions {
  phase: CyclePhase;
  result: AgentFailureResult;
  startedAt: number;
  tokenTotals: { scout: number; worker: number; gatekeeper: number };
  task: string | null;
  baselineSnap: TestSnapshot | undefined;
  postWorkSnap: TestSnapshot | undefined;
  resolveViolations: () => ViolationSummary | undefined;
  /**
   * Post-Worker reset, run before the cause is built. Phases earlier than the
   * Worker have nothing to reset (no commit was made) and omit it.
   */
  cleanup?: () => Promise<void>;
}

/**
 * Convert a non-ok `runAgent` result into a failure-origin discard. The
 * cleanup callback (when supplied) runs the post-Worker reset; phases earlier
 * than the Worker have nothing to reset because no commit was made.
 */
async function failureDiscardFromAgent(
  deps: CycleDeps,
  o: FailureDiscardFromAgentOptions,
): Promise<DiscardEntry> {
  if (o.cleanup) await safeRun(o.cleanup);
  const cause: CrashCause = agentResultToCause(o.result);
  // Resolve violations *after* cleanup runs — the reset itself may emit
  // events worth surfacing in the entry.
  const violations = o.resolveViolations();
  return failureDiscard(deps, {
    phase: o.phase,
    cause,
    startedAt: o.startedAt,
    tokenTotals: o.tokenTotals,
    task: o.task,
    baselineSnap: o.baselineSnap,
    postWorkSnap: o.postWorkSnap,
    violations,
  });
}

function agentResultToCause(result: AgentFailureResult): CrashCause {
  if (result.kind === "schema-failed") {
    return {
      kind: "schema_invalid",
      rawOutput: result.rawOutput,
      zodError: result.zodError,
    };
  }
  if (result.runtimeStatus === "stalled") {
    return { kind: "stalled" };
  }
  if (result.runtimeStatus === "timeout") {
    return { kind: "timed_out" };
  }
  // The "agent runtime error: " prefix is a stable contract — readers
  // (e.g. the Retrospector when it skims `reason` strings) should not try
  // to cluster on this prefix; cluster on the discard `code` instead.
  const prefix = result.previousSchemaError
    ? `prior schema error: ${result.previousSchemaError}; then runtime error: `
    : "agent runtime error: ";
  return {
    kind: "runtime_error",
    message: `${prefix}${result.rawOutput || "(no diagnostic)"}`,
  };
}

function causeToErrorMessage(cause: CrashCause, phase: CyclePhase): string {
  switch (cause.kind) {
    case "stalled":
      return "agent runtime stalled (event-stream inactivity)";
    case "timed_out":
      return "agent runtime timed out";
    case "token_budget_exhausted":
      return `token budget exceeded after ${phase} phase`;
    case "schema_invalid":
      // Surface a short excerpt of the bad output so the Retrospector can
      // cluster on actual bytes, not just the abstract Zod error string.
      return `agent output failed schema validation: ${cause.zodError} | output excerpt: ${summarize(cause.rawOutput, 200)}`;
    case "runtime_error":
      return cause.message || `failed in ${phase}`;
  }
}

async function safeReset(cwd: string, checkpoint: string): Promise<void> {
  await safeRun(() => resetToCommit(cwd, checkpoint));
}

/**
 * Worker / Gatekeeper post-phase reset: scrub bare-repo plants first so a
 * malicious file dropped during the agent phase can't reinterpret the
 * `git reset --hard` invocation. Both calls are best-effort — a plant
 * detected here is logged via the catch-up at the call site (the cycle
 * is already crashing), and a reset failure shouldn't mask the original
 * crash cause.
 */
async function safelyScrubThenReset(deps: CycleDeps, checkpoint: string): Promise<void> {
  try {
    await scrubIfWorktree(deps);
  } catch {
    // The plant gets surfaced through the discard entry's `phase` if the
    // outer catch picks it up; here we swallow so the reset still attempts.
  }
  await safeReset(deps.cwd, checkpoint);
}

async function safeRun(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // Swallow — this runs inside crash-handling and we already have an error
    // to surface; a secondary cleanup failure shouldn't mask it.
  }
}

/**
 * Wrapper around {@link scrubBareRepoPlants}. Skips the scrub when the
 * cycle is driven against a plain repo at `cwd` (no worktree deps
 * supplied) — the shape used by tests that drive the cycle against a
 * plain git repo without a separate worktree on disk. Returns a promise
 * for await-correctness; the underlying scrub does only synchronous fs
 * reads but is declared async, so we mirror its shape to preserve typings.
 */
async function scrubIfWorktree(deps: CycleDeps): Promise<void> {
  if (!deps.worktreeRoot || !deps.runId) return;
  await scrubBareRepoPlants(deps.worktreeRoot, deps.runId);
}

/**
 * Removes untracked agent residue from the worktree — but only in the
 * production shape (a disposable managed worktree, identified by
 * `worktreeRoot` + `runId`). In the plain-repo shape used by tests and
 * non-isolated runs, `deps.cwd` is the user's own checkout, where untracked
 * files are the user's scratch and must survive (spec §6); there it is a
 * no-op. Run paired with the preflight reset, it gives every cycle a pristine
 * starting tree, which is what stops orphans from accumulating (see ADR 028).
 */
async function cleanIfWorktree(deps: CycleDeps): Promise<void> {
  if (!deps.worktreeRoot || !deps.runId) return;
  await cleanWorktree(deps.cwd);
}

/**
 * Decide whether `setup.command` needs to re-run. Returns `false` when
 * setup is unconfigured, the command itself is empty, or the marker file
 * is unchanged since the last successful install. Otherwise `true`.
 */
async function needsReinstall(deps: CycleDeps): Promise<boolean> {
  const setup = deps.config.setup;
  if (!setup?.command) return false;
  // `installedSentinel` (e.g. `node_modules`) is a fast "did anything install"
  // check before we read the marker. If it's configured and missing, install.
  if (setup.installedSentinel) {
    const sentinelPath = resolveInRepo(deps.cwd, setup.installedSentinel);
    if (!existsSync(sentinelPath)) return true;
  }
  // No marker file means "always run" — but only if we don't have a sentinel
  // that confirms a prior install. With a sentinel and no marker, there's no
  // signal to re-run on, so skip.
  if (!setup.markerFile) return !setup.installedSentinel;
  const markerPath = resolveInRepo(deps.cwd, setup.markerFile);
  if (!existsSync(markerPath)) return true;
  const currentHash = hashFile(markerPath);
  const lastHash = readStamp(deps.lastInstallStamp);
  return currentHash !== lastHash;
}

/**
 * Persist the SHA-256 of the current marker file as the "last successful
 * install" stamp. No-op when setup is unconfigured or no stamp path was
 * supplied.
 */
async function updateLastInstallStamp(deps: CycleDeps): Promise<void> {
  const setup = deps.config.setup;
  if (!setup?.markerFile || !deps.lastInstallStamp) return;
  const markerPath = resolveInRepo(deps.cwd, setup.markerFile);
  if (!existsSync(markerPath)) return;
  const hash = hashFile(markerPath);
  await mkdir(dirname(deps.lastInstallStamp), { recursive: true });
  writeFileSync(deps.lastInstallStamp, hash);
}

function resolveInRepo(cwd: string, path: string): string {
  return isAbsolute(path) ? path : join(cwd, path);
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readStamp(path: string | undefined): string | null {
  if (!path || !existsSync(path)) return null;
  return readFileSync(path, "utf8").trim();
}
