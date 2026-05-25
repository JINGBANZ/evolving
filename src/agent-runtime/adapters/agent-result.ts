import type { AgentResult } from "../types.js";

/**
 * Build an {@link AgentResult}, computing `durationMs` from `startedAt`
 * (a `Date.now()` timestamp captured at the start of the run) against the
 * current time. The CLI adapters (`codex`, `claude-cli`) construct every
 * result through this builder so the `durationMs: Date.now() - startedAt`
 * shape lives in exactly one place.
 */
export function makeResult(
  startedAt: number,
  output: string,
  tokensUsed: number,
  status: AgentResult["status"],
): AgentResult {
  return { output, tokensUsed, durationMs: Date.now() - startedAt, status };
}
