/**
 * In-process AI SDK tool adapter. Converts the project's `Tool<T>` palette
 * (defined in `src/tool/`) into an AI SDK `ToolSet` so the `ai-sdk` runtime
 * backend can pass the same tools through `generateText({ tools })`.
 *
 * Mirrors {@link buildEvolvingMcpServer} from `mcp-server.ts` but for the
 * Vercel AI SDK shape. The Tool Layer Contract from
 * [spec §3](../../wiki/specification.md#3-tool-permissions-per-agent) is preserved:
 *
 *   - Each tool's Zod input schema becomes the AI SDK tool's `inputSchema`.
 *   - `execute()` returns a string (the AI SDK lets the model see it as the
 *     tool result), with the structured `ToolResult.data` flattened to text.
 *   - The per-tool `maxResultSizeChars` hard backstop runs *after* the tool's
 *     own size strategy — last-resort safety net per spec §3.
 *   - When the underlying tool reports `isError: true`, the adapter throws so
 *     the AI SDK marks the tool call as failed; the model sees the error
 *     message in the next turn rather than treating it as success.
 */

import { type Tool as AiSdkTool, tool as aiSdkTool, type ToolSet } from "ai";
import { applyHardBackstop, type Tool, type ToolContext } from "../tool/types.js";

/**
 * Build an AI SDK `ToolSet` from Evolving's `Tool<T>[]`. Keys are the tool
 * `name` so the model sees the same identifiers across both backends.
 */
export function buildAiSdkTools(
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool palette per role.
  tools: Tool<any>[],
  ctx: ToolContext,
): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    set[t.name] = toAiSdkTool(t, ctx);
  }
  return set;
}

/**
 * Exported for tests — exercise the wrapper without going through the full
 * `buildAiSdkTools` pipeline. The returned tool's `execute` is what the AI
 * SDK invokes when the model calls our tool.
 */
export function toAiSdkTool<TInput>(t: Tool<TInput>, ctx: ToolContext): AiSdkTool<TInput, string> {
  return aiSdkTool({
    description: t.description,
    inputSchema: t.inputSchema,
    async execute(args) {
      const result = await t.execute(args, ctx);
      const data = applyHardBackstop(result.data, t.maxResultSizeChars);
      // AI SDK signals tool failure via thrown error rather than a status flag.
      // Throwing here yields a tool-error step the model can react to without
      // mistaking an `isError` message for a successful result.
      if (result.isError) throw new ToolExecutionError(t.name, data);
      return data;
    },
  }) as AiSdkTool<TInput, string>;
}

export class ToolExecutionError extends Error {
  constructor(
    public readonly toolName: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolExecutionError";
  }
}
