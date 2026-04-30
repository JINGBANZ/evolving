/**
 * Best-effort parser for a test runner's combined stdout/stderr.
 *
 * Pure function — no I/O, no spawning. Lives in its own module so the
 * regex set and extraction helper can evolve independently of the
 * authoritative `runTests` driver in `./test-runner.ts`.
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

import type { TestResult } from "../schema/test-result.js";

/**
 * Best-effort extraction of `{ passed, failed, skipped, coverage }` from a
 * test runner's combined stdout/stderr. Unmatched fields stay at 0; `raw`
 * always carries the full output so the Gatekeeper has the source.
 */
export function parseTestOutput(raw: string, success: boolean): TestResult {
  return {
    passed: extractFirstNumber(raw, PASSED_PATTERNS),
    failed: extractFirstNumber(raw, FAILED_PATTERNS),
    skipped: extractFirstNumber(raw, SKIPPED_PATTERNS),
    coverage: extractFirstNumber(raw, COVERAGE_PATTERNS, { max: 100 }),
    raw,
    success,
  };
}

const PASSED_PATTERNS = [
  /(\d+)\s+pass(?:ed|ing)?\b/i, // bun: "304 pass", jest: "Tests: 12 passed"
  /\bpassed:?\s*(\d+)/i,
];

const FAILED_PATTERNS = [/(\d+)\s+fail(?:ed|ing)?\b/i, /\bfailed:?\s*(\d+)/i];

const SKIPPED_PATTERNS = [/(\d+)\s+skip(?:ped)?\b/i, /\bskipped:?\s*(\d+)/i];

const COVERAGE_PATTERNS = [
  // bun coverage table footer: "All files          | 99.75 |"
  /\bAll\s+files\b[^\n]*?\|\s*(\d{1,3}(?:\.\d+)?)\s*\|/i,
  // istanbul/jest "All files" line: "All files |   99.75 |   100 |"
  /\bAll\s+files\b\s*\|?\s*(\d{1,3}(?:\.\d+)?)/i,
  // generic "Coverage: 99.5%" / "coverage: 99.5". The `(?!\.\d)` lookahead
  // rejects version strings like "coverage v1.2.3" — without it, the regex
  // would happily extract `1` (or `1.2`) from the first version segment.
  /\bcoverage[^\d\n]*?(\d{1,3}(?:\.\d+)?)(?!\.\d)/i,
];

function extractFirstNumber(
  raw: string,
  patterns: RegExp[],
  bounds: { max?: number } = {},
): number {
  for (const re of patterns) {
    const m = raw.match(re);
    if (!m || !m[1]) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    if (bounds.max !== undefined && n > bounds.max) continue;
    return n;
  }
  return 0;
}
