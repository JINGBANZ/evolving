/**
 * Scalar metrics runner. Per spec §10, each configured metric command
 * is executed at baseline (cycle start) and post-work (after Worker)
 * by the orchestrator — not by any agent. The numeric stdout becomes
 * the metric value; failure or non-numeric output records `null`.
 *
 * Two responsibilities, kept separate so they can be tested in
 * isolation:
 *
 *   - `runMetrics(opts)` spawns each metric command through the
 *     per-cycle `SandboxManager` and returns a `MetricSnapshot`
 *     (per-name `number | null`). Honors `sampleEveryNCycles` —
 *     between samples the entry is `null`, never a stale value.
 *   - `mergeScalarStats(baseline, postWork, metrics)` packs the two
 *     snapshots plus the configured `direction` into the
 *     `ScalarStats` shape from `src/schema/log-entry.ts`, computing
 *     the `improved` flag (null when direction is missing or either
 *     endpoint is null).
 *
 * Per ADR 012, the sandbox is the single command-execution gate.
 * Compound operators, fs/network restrictions, and env scrubbing are
 * all enforced by `sandbox.spawn` — there is no separate validate /
 * allowlist layer here.
 */

import type { SandboxManager } from "../sandbox/manager.js";
import type { Config, MetricEntry } from "../schema/config.js";
import type { ScalarStats } from "../schema/log-entry.js";

export type MetricSnapshot = Record<string, number | null>;

/**
 * Why a metric resolved to `null`. The wire shape (`ScalarStats`, spec §10)
 * doesn't carry this — but the orchestrator surfaces it on stdout so a user
 * can tell "metric is misconfigured" from "metric was skipped this cycle"
 * without having to read agent logs.
 */
export type MetricFailureReason =
  | "skipped"
  | "timeout"
  | "non-zero-exit"
  | "empty-output"
  | "non-numeric-output";

export interface MetricResultEvent {
  name: string;
  value: number | null;
  /** `null` when the metric produced a usable number. */
  reason: MetricFailureReason | null;
}

export interface RunMetricsOptions {
  cwd: string;
  cycleNumber: number;
  metrics: Config["metrics"];
  /** Per-cycle sandbox; each metric command runs through `sandbox.spawn`. */
  sandbox: SandboxManager;
  /** Per-command wall-clock cap. Defaults to 60s. */
  timeoutMs?: number;
  /**
   * Optional caller-owned AbortSignal. Forwarded into `sandbox.spawn` for
   * each metric command so an external abort (orchestrator SIGINT) kills
   * the in-flight metric process and short-circuits the remaining metrics
   * — `sandbox.spawn` returns the timed-out shape (value: null, reason:
   * "timeout") for both the in-flight one and any subsequent pre-aborted
   * spawns, which is the right summary for "user cancelled".
   */
  signal?: AbortSignal;
  /**
   * Optional carried snapshot from a prior cycle. For each metric that this
   * cycle would sample, if `valid` and the snapshot holds a non-null value,
   * reuse it instead of spawning. Skipped (by sampling) metrics stay null
   * regardless — preserving "never a stale value". See `CarriedBaseline` in
   * `./carried-baseline.ts`.
   */
  reuse?: { snapshot: MetricSnapshot; valid: boolean };
  /**
   * Called once per metric after evaluation, success or failure. Lets the
   * orchestrator log misconfigurations / skips without changing the wire
   * shape of `MetricSnapshot`.
   */
  onResult?: (event: MetricResultEvent) => void;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export async function runMetrics(opts: RunMetricsOptions): Promise<MetricSnapshot> {
  const {
    cwd,
    cycleNumber,
    metrics,
    sandbox,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    reuse,
    onResult,
  } = opts;
  const out: MetricSnapshot = {};
  for (const [name, entry] of Object.entries(metrics)) {
    if (entry.sampleEveryNCycles && cycleNumber % entry.sampleEveryNCycles !== 0) {
      out[name] = null;
      emit(onResult, { name, value: null, reason: "skipped" });
      continue;
    }
    // Reuse a carried value when valid and present — no spawn needed. Only
    // reached when this cycle would sample (the skip check above already
    // continued otherwise), so reuse never resurrects a sampled-out metric.
    const reused = reuse?.valid ? reuse.snapshot[name] : undefined;
    // != (not !==): catches both null and an absent key (undefined)
    if (reused != null) {
      out[name] = reused;
      emit(onResult, { name, value: reused, reason: null });
      continue;
    }
    // Short-circuit when the caller's signal already fired — no point
    // dispatching the remaining metrics through the sandbox's pre-aborted
    // path one by one. The orchestrator's own abort short-circuit will
    // unwind the cycle once metrics return.
    if (signal?.aborted) {
      out[name] = null;
      emit(onResult, { name, value: null, reason: "skipped" });
      continue;
    }
    const result = await runOne(entry, cwd, sandbox, timeoutMs, signal);
    out[name] = result.value;
    emit(onResult, { name, ...result });
  }
  return out;
}

/**
 * Invoke a user-supplied logging callback without letting it crash the cycle.
 * `runMetrics` runs at every cycle boundary; a buggy logger would otherwise
 * tear down the loop on a metric we already evaluated successfully.
 */
function emit(
  onResult: ((event: MetricResultEvent) => void) | undefined,
  event: MetricResultEvent,
): void {
  if (!onResult) return;
  try {
    onResult(event);
  } catch {
    // Swallow — logging hooks are best-effort. The metric value is already
    // captured in `out` so the cycle entry remains correct.
  }
}

interface RunOneResult {
  value: number | null;
  reason: MetricFailureReason | null;
}

async function runOne(
  entry: MetricEntry,
  cwd: string,
  sandbox: SandboxManager,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<RunOneResult> {
  // Sandbox failures (initialization, wrap, spawn) surface as exceptions —
  // the orchestrator catches them at the phase boundary and records a crash.
  // Here we only branch on the structured spawn result. Per the
  // `SandboxedSpawnResult` contract, `exitCode === null` only occurs when
  // `timedOut === true`, so the timeout check below covers that case.
  const r = await sandbox.spawn({ command: entry.command, cwd, timeoutMs, signal });
  // Caller-driven abort short-circuits to "skipped" — a user Ctrl+C in the
  // middle of a metric command is not a misconfiguration to surface.
  if (r.aborted) return { value: null, reason: "skipped" };
  if (r.timedOut) return { value: null, reason: "timeout" };
  if (r.exitCode !== 0) return { value: null, reason: "non-zero-exit" };

  const trimmed = r.stdout.trim();
  if (!trimmed) return { value: null, reason: "empty-output" };
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { value: null, reason: "non-numeric-output" };
  return { value: n, reason: null };
}

export function mergeScalarStats(
  baseline: MetricSnapshot,
  postWork: MetricSnapshot,
  metrics: Config["metrics"],
): ScalarStats {
  const result: ScalarStats = {};
  for (const [name, entry] of Object.entries(metrics)) {
    const b = baseline[name] ?? null;
    const p = postWork[name] ?? null;
    const direction = entry.direction;
    let improved: boolean | null;
    if (!direction || b === null || p === null) {
      improved = null;
    } else {
      improved = direction === "higher" ? p > b : p < b;
    }
    result[name] =
      direction === undefined
        ? { baseline: b, postWork: p, improved }
        : { baseline: b, postWork: p, direction, improved };
  }
  return result;
}
