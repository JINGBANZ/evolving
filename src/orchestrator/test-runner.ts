/**
 * Authoritative test runner. The orchestrator runs the configured test
 * command at two fixed points per cycle — baseline (cycle start) and
 * post-work (after Worker) — and the resulting `TestResult` is what the
 * Gatekeeper sees. The Worker may run tests during its phase for its own
 * feedback loop, but those results are not piped back here.
 *
 * Spec §4 fixes the wire shape (`{ passed, failed, skipped, coverage, raw, success }`).
 * `runTests` shells out via `validateCommand` (the same compound-rejection
 * gate `runCommand` uses), captures combined stdout/stderr, and extracts
 * what it can from the output. Anything unparseable becomes `0` for
 * counts and `0` for coverage — `success` is driven by exit code, which
 * is the single non-fuzzy signal we always have.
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

import { spawn } from "node:child_process";
import type { TestResult } from "../schema/test-result.js";
import { tokenizeCommand, validateCommand } from "../tool/validate-command.js";
import { parseTestOutput } from "./parse-test-output.js";

// Re-export for backward compatibility — callers that import
// `parseTestOutput` from this module should keep working.
export { parseTestOutput };

export interface RunTestsOptions {
  cwd: string;
  command: string;
  /** Wall-clock cap. Default: 30 minutes. Test suites are slow; we don't budget them. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

export async function runTests(opts: RunTestsOptions): Promise<TestResult> {
  const { cwd, command, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;

  // Compound rejection — same gate runCommand uses. Defense-in-depth: even if
  // a misconfigured config slips a `&&` past the schema, validateCommand
  // refuses to spawn it.
  const validation = validateCommand(command, [command]);
  if (!validation.ok) {
    return failedResult(`test command rejected: ${validation.reason}`, false);
  }

  const tokens = tokenizeCommand(command);
  const [program, ...args] = tokens;
  if (!program) return failedResult("test command was empty after tokenization", false);

  const result = await runOnce(program, args, cwd, timeoutMs);
  const success = result.exitCode === 0;
  return parseTestOutput(result.combined, success);
}

function failedResult(reason: string, success: boolean): TestResult {
  return { passed: 0, failed: 0, skipped: 0, coverage: 0, raw: reason, success };
}

interface SpawnResult {
  combined: string;
  exitCode: number | null;
}

function runOnce(
  program: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, shell: false });
    let combined = "";
    let killed = false;
    let resolved = false;

    const finish = (r: SpawnResult) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(r);
    };

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => {
      combined += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      combined += d.toString();
    });
    child.on("error", (err: Error) => {
      finish({ combined: `spawn error: ${err.message}`, exitCode: null });
    });
    child.on("close", (code) => {
      finish({ combined, exitCode: killed ? null : code });
    });
  });
}
