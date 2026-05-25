/**
 * Baseline preflight — verify the user's `testing.command` passes once
 * before opening the cycle loop.
 *
 * Without this, a broken test command silently crashes every cycle at
 * `baseline → runtime_error` until `safety.maxCyclesWithoutProgress`
 * trips (default: 5). The user sees N lines of `cycle K: crash · Xs ·
 * 0 tokens` and a log full of truncated stderr, with no clear pointer
 * to "your test command itself is the problem, not the agent." The
 * preflight collapses that to a single message and a non-zero exit.
 *
 * Scope is deliberately narrow: the preflight does NOT diagnose *why*
 * tests fail. It runs the command once, parses the result, and if
 * baseline isn't green it surfaces a useful slice of the output so the
 * user can reproduce locally. Anything richer belongs in the test
 * runner itself, not in a preflight wrapper.
 */

import { runTests } from "../orchestrator/test-runner.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { TestResult } from "../schema/test-result.js";

export interface BaselinePreflightOptions {
  cwd: string;
  command: string;
  sandbox: SandboxManager;
  /** Wall-clock cap. Forwarded to `runTests`. */
  timeoutMs?: number;
  /**
   * Optional caller-owned AbortSignal. Forwarded to `runTests` so an
   * external SIGINT kills the preflight test process immediately rather
   * than waiting on its 30-minute default timeout. M1.4 wires the
   * top-level `runAbort.signal` into this preflight from `cli/run.ts`.
   */
  signal?: AbortSignal;
}

export type BaselinePreflightResult =
  | {
      ok: true;
      passed: number;
      failed: number;
      coverage: number;
      result: TestResult;
    }
  | { ok: false; aborted: true }
  | {
      ok: false;
      aborted?: false;
      passed: number;
      failed: number;
      coverage: number;
      /**
       * Lines from the raw test output that name failing tests or the
       * first error message. Bounded; intended to be printed to the
       * user without further processing.
       */
      summary: string;
    };

export async function runBaselinePreflight(
  opts: BaselinePreflightOptions,
): Promise<BaselinePreflightResult> {
  const result = await runTests({
    cwd: opts.cwd,
    command: opts.command,
    sandbox: opts.sandbox,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  if (result.aborted) {
    return { ok: false, aborted: true };
  }
  if (result.success) {
    const { aborted: _aborted, ...testResult } = result;
    return {
      ok: true,
      passed: result.passed,
      failed: result.failed,
      coverage: result.coverage,
      result: testResult,
    };
  }
  return {
    ok: false,
    passed: result.passed,
    failed: result.failed,
    coverage: result.coverage,
    summary: summarizeBaselineFailure(result.raw),
  };
}

/**
 * Extract a useful slice of failing-test output from a `bun test` /
 * `jest` / generic test-runner stream.
 *
 * Strategy: pick lines that look like failure signals — `(fail)` from
 * bun, `✗`/`✘` from jest/mocha, `FAIL` prefixes — and the immediately
 * adjacent "error:" or stack-frame line. Cap at 20 lines (60 if the
 * runner produced no recognizable markers, in which case the tail of
 * the output is the best we can do).
 *
 * Intentionally pattern-based, not parser-driven: the orchestrator
 * already supports a handful of test runners and tomorrow it'll
 * support more. A regex sweep degrades gracefully on unfamiliar
 * formats; a parser silently misses them.
 */
export function summarizeBaselineFailure(raw: string): string {
  const lines = raw.split("\n");
  const FAIL_MARKERS = /\(fail\)|^FAIL\b|^ {2}✗|^ {2}✘|^not ok |^error:/i;
  const picked: string[] = [];
  for (let i = 0; i < lines.length && picked.length < 20; i++) {
    if (FAIL_MARKERS.test(lines[i] ?? "")) {
      picked.push(lines[i] ?? "");
    }
  }
  if (picked.length > 0) return picked.join("\n");
  // No structured markers — fall back to the last 60 lines so the user
  // at least sees what the runner printed before exiting non-zero.
  return lines.slice(-60).join("\n").trim();
}
