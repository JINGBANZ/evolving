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
 * output. Anything unparseable becomes `0` for counts and `0` for
 * coverage — `success` is driven by exit code, which is the single
 * non-fuzzy signal we always have.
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
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

export async function runTests(opts: RunTestsOptions): Promise<TestResult> {
  const { cwd, command, sandbox, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;

  const r = await sandbox.spawn({ command, cwd, timeoutMs });
  const success = r.exitCode === 0 && !r.timedOut;
  const raw = `${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}`;
  return parseTestOutput(raw, success);
}
