/**
 * Shared types and helpers for the tool layer.
 *
 * Every tool exposed to an agent follows the contract in
 * `wiki/specification.md` §3:
 *
 * - Returns a structured {@link ToolResult}; never throws to the agent.
 * - Validates input via a Zod schema before executing.
 * - Picks its own size strategy (pagination, head-limit, head+marker+spill)
 *   per `wiki/specification.md` §3 — Tool Layer Contract.
 * - Has a `maxResultSizeChars` hard backstop so a misconfigured tool can't
 *   blow the agent's context window. The backstop is the last line of
 *   defense; tools are expected to keep their per-tool strategy below it.
 */

import type { ZodType } from "zod";

export interface ToolResult {
  data: string;
  isError: boolean;
}

export interface ToolContext {
  /** Absolute path the agent is scoped to. All paths must resolve inside this. */
  cwd: string;
}

export interface Tool<TInput> {
  name: string;
  description: string;
  inputSchema: ZodType<TInput>;
  /** Per-tool override; falls back to {@link DEFAULT_MAX_RESULT_SIZE_CHARS}. */
  maxResultSizeChars?: number;
  execute(input: TInput, ctx: ToolContext): Promise<ToolResult>;
}

export const DEFAULT_MAX_RESULT_SIZE_CHARS = 100_000;

/**
 * Last-resort safety net: if a tool's own strategy somehow returns more than
 * the cap, hard-slice and append a marker. Not expected to fire in practice —
 * a tool tripping this is a bug in that tool's size strategy.
 */
export function applyHardBackstop(
  data: string,
  max: number = DEFAULT_MAX_RESULT_SIZE_CHARS,
): string {
  if (data.length <= max) return data;
  return `${data.slice(0, max)}\n\n... [hard backstop: result exceeded ${max} chars and was truncated] ...`;
}
