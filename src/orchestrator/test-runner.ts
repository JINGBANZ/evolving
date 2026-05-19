/**
 * Authoritative test runner. The orchestrator runs the configured test
 * command at two fixed points per cycle — baseline (cycle start) and
 * post-work (after Worker) — and the resulting `TestResult` is what the
 * Gatekeeper sees. The Worker may run tests during its phase for its own
 * feedback loop, but those results are not piped back here.
 *
 * Spec §4 fixes the wire shape (`{ passed, failed, skipped, coverage, raw, success }`).
 * `runTests` shells out via the per-cycle `SandboxManager` (so the test
 * command runs under the same fs/network restrictions as Worker tools),
 * captures combined stdout/stderr, and extracts what it can from the
 * output.
 *
 * **`success` semantics.** A test runner's exit code conflates two
 * distinct outcomes: "a test failed" and "a secondary gate the runner
 * also enforces tripped" (bun coverage threshold, jest --maxWorkers
 * resource gate, vitest --bail, mutation-score floors, lint-in-test).
 * The orchestrator only cares about the first — a coverage-threshold
 * trip is the user's host-side hygiene contract, not a regression the
 * agent should react to (and the orchestrator has its own coverage
 * gate via `config.testing.coverageThreshold` that ingests the parsed
 * `coverage` number). So `success` is:
 *
 *   - false if the runner timed out (no result either way);
 *   - true if exit code is 0 (unambiguously clean);
 *   - true if exit code is non-zero AND we parsed `passed > 0` AND
 *     `failed === 0` — proves the runner actually ran a non-empty
 *     suite and reported no failures, so the non-zero exit is from a
 *     secondary gate, not a test failure;
 *   - false otherwise (crashed before reporting anything, parser
 *     couldn't find counts, or failures were reported).
 *
 * This means the orchestrator does not require users to disable their
 * coverage threshold or split their bunfig to run `evolving run`
 * against their own repo — evolving adapts to the project's test
 * runner, not the other way around.
 *
 * **Why the parsers are loose.** Different test runners (vitest, jest,
 * bun, pytest, …) format their summaries differently. We try a small set
 * of well-known patterns; on miss, we still return a usable result with
 * `success` from the exit code and `raw` carrying the full output for
 * the Gatekeeper to read. The Gatekeeper is not reading our parsed
 * counts as primary evidence — `raw` and `success` are.
 *
 * **A returned `0` for `passed`/`failed`/`skipped` is ambiguous.** It
 * means *either* "the test runner reported zero" *or* "we couldn't parse
 * the format." Anyone reading these counts as a hard signal is wrong;
 * consult `raw` and `success` first. Keeping the schema field a `number`
 * (rather than `number | null`) avoids a wire-format change for what is
 * already a best-effort pretty-print.
 */

import type { SandboxManager } from "../sandbox/manager.js";
import type { TestResult } from "../schema/test-result.js";
import { parseTestOutput } from "./parse-test-output.js";

// Re-export for backward compatibility — callers that import
// `parseTestOutput` from this module should keep working.
export { parseTestOutput };

export interface RunTestsOptions {
  cwd: string;
  command: string;
  /** Per-cycle sandbox; the test command runs through `sandbox.spawn`. */
  sandbox: SandboxManager;
  /** Wall-clock cap. Default: 30 minutes. Test suites are slow; we don't budget them. */
  timeoutMs?: number;
  /**
   * Optional caller-owned AbortSignal. Forwarded into `sandbox.spawn` so an
   * external abort (e.g. orchestrator-side SIGINT) tears down a long-running
   * test process immediately rather than waiting on the 30-minute timeout.
   */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

export async function runTests(opts: RunTestsOptions): Promise<TestResult & { aborted: boolean }> {
  const { cwd, command, sandbox, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = opts;

  const r = await sandbox.spawn({ command, cwd, timeoutMs, signal });
  const raw = `${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}`;
  // Parse first so we can use `passed` / `failed` to disambiguate a
  // non-zero exit from a secondary runner gate vs. an actual test
  // failure. See the module comment for `success` semantics.
  const parsed = parseTestOutput(raw, false);
  const cleanExit = r.exitCode === 0 && !r.timedOut && !r.aborted;
  const passedWithSecondaryGateTrip =
    !r.timedOut && !r.aborted && r.exitCode !== 0 && parsed.passed > 0 && parsed.failed === 0;
  // `aborted` is surfaced separately so the orchestrator can short-circuit
  // to an interrupted cycle on a user Ctrl+C rather than mis-classifying
  // the empty result as a baseline failure.
  return { ...parsed, success: cleanExit || passedWithSecondaryGateTrip, aborted: r.aborted };
}
