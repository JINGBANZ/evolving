import type { TestResult } from "../schema/test-result.js";
import type { MetricSnapshot } from "./metrics-runner.js";

/**
 * A baseline measurement carried from one cycle to the next. When the next
 * cycle's starting tree is provably identical to the tree these were measured
 * against (same commit, no reinstall since), the orchestrator reuses them
 * instead of re-running the suite — see the baseline phase in `run-cycle.ts`.
 *
 * `cycleNumber` is intentionally absent: per-metric reuse keys on the carried
 * value being non-null plus the consuming cycle's own sampling decision, which
 * is self-correcting regardless of which cycle produced the value.
 */
export interface CarriedBaseline {
  /** The commit whose tree these measurements describe. */
  commit: string;
  /** Full test result — success / skipped / raw, not just the snapshot. */
  tests: TestResult;
  /** Per-metric values; null = skipped (sampling) or failed. */
  metrics: MetricSnapshot;
  /** Built-in LOC; null when neither tokei nor cloc is on PATH. */
  loc: number | null;
}
