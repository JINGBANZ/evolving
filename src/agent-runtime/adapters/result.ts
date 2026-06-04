/**
 * Helpers the CLI-spawning adapters (`codex`, `claude-code`) use to turn a
 * finished subprocess into an {@link AgentResult} or a failure message.
 * Both live here so the `durationMs: Date.now() - startedAt` shape and the
 * stderr-tail formatting each have a single home.
 */

import type { AgentResult } from "../types.js";

/**
 * Build an {@link AgentResult}, computing `durationMs` from `startedAt`
 * (a `Date.now()` timestamp captured at the start of the run) against the
 * current time.
 */
export function makeResult(
  startedAt: number,
  output: string,
  tokensUsed: number,
  status: AgentResult["status"],
): AgentResult {
  return { output, tokensUsed, durationMs: Date.now() - startedAt, status };
}

/**
 * Format the last few stderr lines as a parenthetical suffix for an error
 * message, or `""` when stderr was empty. Keeps adapter failure messages
 * compact while preserving the most recent diagnostic output.
 */
export function formatStderrTail(stderrBuf: string): string {
  const tail = stderrBuf.trim().split("\n").slice(-3).join(" | ");
  return tail.length > 0 ? ` (stderr: ${tail})` : "";
}

/**
 * Build the diagnostic message both CLI adapters surface on a non-zero
 * exit: `<label> exited <code>: <reasons>` with the stderr tail appended.
 * Centralizing the format here keeps the shape the orchestrator's
 * crash-learnings synthesizer parses identical across adapters.
 */
export function formatExitError(
  label: string,
  exitCode: number | null,
  reasons: string,
  stderrBuf: string,
): string {
  return `${label} exited ${exitCode}: ${reasons}${formatStderrTail(stderrBuf)}`;
}
