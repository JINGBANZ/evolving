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
 * **`success` semantics (ADR 030).** The configured test command's exit
 * code is authoritative: `success = exit 0 && !timedOut && !aborted`. A
 * non-zero exit — whether from a failing test or a secondary gate the
 * runner also enforces (bun coverage threshold, jest --maxWorkers,
 * vitest --bail, lint-in-test) — is *not* success. The orchestrator does
 * not try to second-guess *why* the command failed here; it interprets a
 * non-zero exit **relative to the cycle's baseline** (a green→red
 * transition is a regression → discard; an already-red baseline triggers
 * climb-toward-green). That baseline-relative reading is what lets the
 * loop honor the project's own contract — coverage threshold included —
 * without the loop needing to know the contract. See `run-cycle.ts` for
 * the baseline / regression / climb logic and ADR 030 for the rationale.
 *
 * `parsed.passed` is the "did the suite actually run" discriminator the
 * caller uses to separate a red-but-ran result (`passed > 0`) from a
 * runner that crashed before reporting anything (`passed === 0`,
 * e.g. a syntax error or missing dep) — the latter is a genuine error,
 * not a climbable baseline.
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
  const parsed = parseTestOutput(raw, false);
  // The exit code is authoritative (ADR 030): any non-zero exit — failing
  // test or secondary gate (coverage, lint-in-test) — is not success. The
  // orchestrator reads a non-zero exit relative to the cycle baseline.
  const success = r.exitCode === 0 && !r.timedOut && !r.aborted;
  // `aborted` is surfaced separately so the orchestrator can short-circuit
  // to an interrupted cycle on a user Ctrl+C rather than mis-classifying
  // the empty result as a baseline failure.
  return { ...parsed, success, aborted: r.aborted };
}
