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
 *      Any phase failure (schema, runtime, exception) → reset, log crash.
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
 * running total exceeds the cap, the cycle resolves as a crash with
 * `phase` set to whichever phase just put it over the line.
 */

import { homedir } from "node:os";
import { type CrashCause, synthesizeCrashLearnings } from "../agent-runtime/crash-learnings.js";
import { summarizeHistory } from "../agent-runtime/history.js";
import {
  type RunAgentBase,
  runGatekeeper,
  runScout,
  runWorker,
} from "../agent-runtime/run-agent.js";
import type { AgentRuntime } from "../agent-runtime/runtime.js";
import type { AgentRole, ToolsetPaths } from "../agent-runtime/toolset.js";
import { classifyDiff } from "../diff-classifier/index.js";
import { getCurrentCommitHash, resetToCommit } from "../git/checkpoint.js";
import { getGitDiffSummary } from "../git/diff-summary.js";
import { runGit } from "../git/run-git.js";
import { createSandboxManager, type SandboxManager } from "../sandbox/manager.js";
import { buildSandboxProfile } from "../sandbox/profile.js";
import type { Config } from "../schema/config.js";
import type {
  CrashEntry,
  CycleEntry,
  DiffStats,
  DiscardEntry,
  IdleEntry,
  KeepEntry,
  ScalarStats,
  TestSnapshot,
} from "../schema/log-entry.js";
import type { TestResult } from "../schema/test-result.js";
import { runBuiltinLoc } from "./builtin-metrics.js";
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
  toolsetPaths: ToolsetPaths;
  /**
   * Optional logging hook for metric evaluation. Called once per metric per
   * sample (baseline + post-work) with the value + reason for any null.
   * Enables `evolving run` to surface "metric is misconfigured" vs
   * "metric was skipped this cycle" without re-deriving from log entries.
   */
  onMetricResult?: (phase: "baseline" | "postWork", event: MetricResultEvent) => void;
}

export async function runCycle(deps: CycleDeps): Promise<CycleEntry> {
  const startedAt = Date.now();
  const tokenTotals = { scout: 0, worker: 0, gatekeeper: 0 };
  let phase: CrashEntry["phase"] = "baseline";
  let task: string | null = null;
  let baselineSnap: TestSnapshot | undefined;
  let postWorkSnap: TestSnapshot | undefined;
  // One sandbox per cycle — shared by `runTests` (baseline + post-work) and
  // by the Worker's `runCommand` via `baseRunDeps`. ASRT initializes lazily
  // on first `spawn`, so constructing it up-front is free.
  const sandbox = buildCycleSandbox(deps);

  let checkpoint: string;
  try {
    checkpoint = await getCurrentCommitHash(deps.cwd);
  } catch (err) {
    // Pre-checkpoint failure — nothing to reset, no tests captured.
    return crashEntryFromException(
      deps,
      phase,
      err,
      startedAt,
      tokenTotals,
      null,
      undefined,
      undefined,
    );
  }

  try {
    // ----- Baseline tests + metrics ------------------------------------
    const baseline = await runTests({
      cwd: deps.cwd,
      command: deps.config.testing.command,
      sandbox,
    });
    baselineSnap = toSnapshot(baseline);
    if (!baseline.success) {
      return crashEntry(
        deps,
        "baseline",
        { kind: "runtime_error", message: summarize(baseline.raw) },
        startedAt,
        tokenTotals,
        null,
        baselineSnap,
        undefined,
      );
    }
    const baselineMetrics = await runMetrics({
      cwd: deps.cwd,
      cycleNumber: deps.cycleNumber,
      metrics: deps.config.metrics,
      sandbox,
      onResult: (event) => deps.onMetricResult?.("baseline", event),
    });
    const baselineLoc = await runBuiltinLoc({ cwd: deps.cwd });

    // ----- Scout -------------------------------------------------------
    phase = "scout";
    const coverageMet = baseline.coverage >= deps.config.testing.coverageThreshold;
    const constraint = coverageMet
      ? null
      : `Coverage is ${baseline.coverage}% (threshold ${deps.config.testing.coverageThreshold}%). You MUST pick a task that adds tests.`;
    const base = baseRunDeps(deps, sandbox);
    const scoutInput = formatScoutInput(deps.config.goal, baseline, constraint);
    const scoutResult = await runScout(base, scoutInput);
    tokenTotals.scout = scoutResult.tokensUsed;

    if (scoutResult.kind !== "ok") {
      return crashFromAgent(
        deps,
        "scout",
        scoutResult,
        startedAt,
        tokenTotals,
        null,
        baselineSnap,
        undefined,
      );
    }
    if (scoutResult.output.kind === "idle") {
      return idleEntryOf(
        deps,
        scoutResult.output.learnings,
        startedAt,
        tokenTotals,
        baselineSnap,
        scoutResult.output.confusions,
      );
    }
    task = scoutResult.output.what;
    if (overTokenBudget(tokenTotals, deps.config)) {
      return crashEntry(
        deps,
        "scout",
        { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        undefined,
      );
    }

    // ----- Worker ------------------------------------------------------
    phase = "worker";
    const workerInput = formatWorkerInput(scoutResult.output);
    const workerResult = await runWorker(base, workerInput);
    tokenTotals.worker = workerResult.tokensUsed;
    if (workerResult.kind !== "ok") {
      // The Worker may have committed before failing on its final structured
      // output (schema-fail) or before the runtime tore down (timeout/error).
      // Reset so the orphan commit doesn't carry into the next cycle as the
      // implicit baseline — a kept commit must come from a Gatekeeper "keep".
      return crashFromAgent(
        deps,
        "worker",
        workerResult,
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        undefined,
        () => resetToCommit(deps.cwd, checkpoint),
      );
    }
    const workerNotes = workerResult.output.notes;
    if (overTokenBudget(tokenTotals, deps.config)) {
      // Same reasoning as the schema/runtime-fail path above.
      await safeReset(deps.cwd, checkpoint);
      return crashEntry(
        deps,
        "worker",
        { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        undefined,
      );
    }

    // ----- Post-work tests + metrics ----------------------------------
    phase = "test";
    const postWork = await runTests({
      cwd: deps.cwd,
      command: deps.config.testing.command,
      sandbox,
    });
    postWorkSnap = toSnapshot(postWork);
    const postWorkMetrics = await runMetrics({
      cwd: deps.cwd,
      cycleNumber: deps.cycleNumber,
      metrics: deps.config.metrics,
      sandbox,
      onResult: (event) => deps.onMetricResult?.("postWork", event),
    });
    const postWorkLoc = await runBuiltinLoc({ cwd: deps.cwd });
    const scalarStats = composeScalarStats(
      baselineMetrics,
      postWorkMetrics,
      baselineLoc.value,
      postWorkLoc.value,
      deps.config,
    );

    // ----- Diff classification ----------------------------------------
    phase = "diff-classifier";
    const diffSummary = await getGitDiffSummary({
      cwd: deps.cwd,
      ref: checkpoint,
      testFilePatterns: deps.config.boundaries.testFilePatterns,
    });
    const diffStats = classifyDiff(diffSummary, deps.config.boundaries.testFilePatterns);
    const rawDiff = await runGit(deps.cwd, ["diff", `${checkpoint}..HEAD`]);

    // ----- Gatekeeper -------------------------------------------------
    phase = "gatekeeper";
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
    if (gateResult.kind !== "ok") {
      return crashFromAgent(
        deps,
        "gatekeeper",
        gateResult,
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap,
        () => resetToCommit(deps.cwd, checkpoint),
      );
    }
    if (overTokenBudget(tokenTotals, deps.config)) {
      await safeReset(deps.cwd, checkpoint);
      return crashEntry(
        deps,
        "gatekeeper",
        { kind: "token_budget_exhausted" },
        startedAt,
        tokenTotals,
        task,
        baselineSnap,
        postWorkSnap,
      );
    }

    // ----- Resolution -------------------------------------------------
    const confusionsByPhase = {
      scout: scoutResult.output.confusions,
      worker: workerResult.output.confusions,
      gatekeeper: gateResult.output.confusions,
    };
    if (gateResult.output.status === "keep") {
      const finalCommit = await getCurrentCommitHash(deps.cwd);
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
      });
    }
    await resetToCommit(deps.cwd, checkpoint);
    return discardEntryOf(deps, {
      startedAt,
      tokenTotals,
      baselineSnap,
      postWorkSnap,
      confusionsByPhase,
      task,
      reason: gateResult.output.reason,
      diffStats,
      metrics: scalarStats,
      learnings: gateResult.output.learnings,
    });
  } catch (err) {
    // Catch-all: any unexpected exception during the loop. Reset so the
    // working tree is clean before the next cycle, then log the crash.
    await safeReset(deps.cwd, checkpoint);
    return crashEntryFromException(
      deps,
      phase,
      err,
      startedAt,
      tokenTotals,
      task,
      baselineSnap,
      postWorkSnap,
    );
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

function baseRunDeps(deps: CycleDeps, sandbox: SandboxManager): RunAgentBase {
  return {
    runtime: deps.runtime,
    config: deps.config,
    rolePrompts: deps.rolePrompts,
    toolsetPaths: deps.toolsetPaths,
    workingDir: deps.cwd,
    preamble: {
      cycleNumber: deps.cycleNumber,
      historySummary: summarizeHistory(deps.history),
    },
    sandbox,
  };
}

/**
 * Construct the per-cycle sandbox the Worker's `runCommand` routes through.
 * Strangler-transitional: until the worktree-sandbox plan finishes Section 4,
 * `cwd` doubles as both the user-repo root and the worktree root — there is
 * no separate worktree on disk yet. The sandbox profile's `userRepoRoot ===
 * worktreeRoot` codepath is benign: writes to cwd are allowed, and the
 * per-worktree git plumbing paths under `userGit/worktrees/<runId>/` simply
 * don't exist yet (the deny rules pointing at them are no-ops). Tasks 23–27
 * tighten this once `runCycle` receives a real `RunPaths`.
 *
 * `runId` is derived from `cycleNumber` for stable per-cycle scoping; ASRT
 * never persists this value, it only flows into deny-list path construction.
 */
function buildCycleSandbox(deps: CycleDeps): SandboxManager {
  const network = deps.config.runtime.network ?? "allow";
  const envPassthrough = deps.config.runtime.env?.passthrough ?? [];
  const profile = buildSandboxProfile({
    userRepoRoot: deps.cwd,
    worktreeRoot: deps.cwd,
    runId: `cycle-${deps.cycleNumber}`,
    network,
    envPassthrough,
    homePath: homedir(),
  });
  return createSandboxManager({ profile });
}

function toSnapshot(r: TestResult): TestSnapshot {
  return { passed: r.passed, failed: r.failed, coverage: r.coverage };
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

function discardEntryOf(
  deps: CycleDeps,
  f: BaseEntryFields & {
    task: string | null;
    reason: string;
    diffStats: DiffStats;
    metrics: ScalarStats;
    learnings: string;
  },
): DiscardEntry {
  return {
    ...commonFields(deps, f),
    status: "discard",
    task: f.task ?? "(unknown)",
    reason: f.reason,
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
): IdleEntry {
  return {
    ...commonFields(deps, {
      startedAt,
      tokenTotals,
      baselineSnap,
      postWorkSnap: undefined,
      confusionsByPhase: scoutConfusions ? { scout: scoutConfusions } : undefined,
    }),
    status: "idle",
    learnings,
  };
}

function crashEntry(
  deps: CycleDeps,
  phase: CrashEntry["phase"],
  cause: CrashCause,
  startedAt: number,
  tokenTotals: { scout: number; worker: number; gatekeeper: number },
  task: string | null,
  baselineSnap: TestSnapshot | undefined,
  postWorkSnap: TestSnapshot | undefined,
): CrashEntry {
  const { reason, learnings } = synthesizeCrashLearnings(phase, cause);
  return {
    ...commonFields(deps, { startedAt, tokenTotals, baselineSnap, postWorkSnap }),
    status: "crash",
    task,
    phase,
    crashReason: reason,
    error: causeToErrorMessage(cause, phase),
    learnings,
  };
}

/**
 * Wraps a raw thrown exception into a `runtime_error` cause and builds a
 * crash entry. Used at the two `catch` sites that bubble up unstructured
 * `unknown` values; structured throw points use {@link crashEntry} directly.
 */
function crashEntryFromException(
  deps: CycleDeps,
  phase: CrashEntry["phase"],
  err: unknown,
  startedAt: number,
  tokenTotals: { scout: number; worker: number; gatekeeper: number },
  task: string | null,
  baselineSnap: TestSnapshot | undefined,
  postWorkSnap: TestSnapshot | undefined,
): CrashEntry {
  const message = err instanceof Error ? err.message : String(err);
  const cause: CrashCause = { kind: "runtime_error", message };
  return crashEntry(deps, phase, cause, startedAt, tokenTotals, task, baselineSnap, postWorkSnap);
}

/**
 * Convert a non-ok `runAgent` result into a CrashEntry. The cleanup
 * callback (when supplied) runs the post-Worker reset; phases earlier
 * than the Worker have nothing to reset because no commit was made.
 */
async function crashFromAgent(
  deps: CycleDeps,
  phase: CrashEntry["phase"],
  result:
    | { kind: "schema-failed"; rawOutput: string; zodError: string }
    | {
        kind: "runtime-failed";
        rawOutput: string;
        runtimeStatus: "stalled" | "timeout" | "error";
        previousSchemaError?: string;
      },
  startedAt: number,
  tokenTotals: { scout: number; worker: number; gatekeeper: number },
  task: string | null,
  baselineSnap: TestSnapshot | undefined,
  postWorkSnap: TestSnapshot | undefined,
  cleanup?: () => Promise<void>,
): Promise<CrashEntry> {
  if (cleanup) await safeRun(cleanup);
  const cause: CrashCause = agentResultToCause(result);
  return crashEntry(deps, phase, cause, startedAt, tokenTotals, task, baselineSnap, postWorkSnap);
}

function agentResultToCause(
  result:
    | { kind: "schema-failed"; rawOutput: string; zodError: string }
    | {
        kind: "runtime-failed";
        rawOutput: string;
        runtimeStatus: "stalled" | "timeout" | "error";
        previousSchemaError?: string;
      },
): CrashCause {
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
  // (e.g. the Retrospector when it skims `error` strings) should not try
  // to cluster on this prefix; cluster on `crashReason` instead.
  const prefix = result.previousSchemaError
    ? `prior schema error: ${result.previousSchemaError}; then runtime error: `
    : "agent runtime error: ";
  return {
    kind: "runtime_error",
    message: `${prefix}${result.rawOutput || "(no diagnostic)"}`,
  };
}

function causeToErrorMessage(cause: CrashCause, phase: CrashEntry["phase"]): string {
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
      return cause.message || `crashed in ${phase}`;
  }
}

async function safeReset(cwd: string, checkpoint: string): Promise<void> {
  await safeRun(() => resetToCommit(cwd, checkpoint));
}

async function safeRun(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch {
    // Swallow — this runs inside crash-handling and we already have an error
    // to surface; a secondary cleanup failure shouldn't mask it.
  }
}

function summarize(s: string, max = 200): string {
  const flat = s.trim().replace(/\s+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
