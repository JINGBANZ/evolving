/**
 * In-process MCP server adapter. Converts the project's `Tool<T>` palette
 * (defined in `src/tool/`) into a Claude Agent SDK MCP server config so
 * Claude Code subprocesses can call our tools as `mcp__evolving__<name>`.
 *
 * Per [ADR 006](../../wiki/decisions/006-runtime-adapter.md): every Claude
 * Code built-in is disabled and our toolset is the only surface agents
 * touch. The conversion preserves the Tool Layer Contract from
 * [spec §3](../../wiki/specification.md#3-tool-permissions-per-agent):
 *
 *   - Each tool's Zod input schema becomes the MCP tool's input schema.
 *   - The structured `ToolResult { data, isError }` becomes the MCP
 *     `CallToolResult` with one text-content block.
 *   - The per-tool `maxResultSizeChars` hard backstop runs *after* the
 *     tool's own size strategy — last-resort safety net per spec §3.
 *
 * Tools are stateless; the adapter passes the same `ToolContext` (cwd) to
 * every invocation. Per-cycle state lives elsewhere (the orchestrator
 * builds the context once per agent run).
 */

import type {
  McpSdkServerConfigWithInstance,
  SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import type { z } from "zod";
import { applyHardBackstop, type Tool, type ToolContext } from "../tool/types.js";

export const MCP_SERVER_NAME = "evolving";
/** Prefix Claude Code uses for MCP-exposed tools: `mcp__<server>__<tool>`. */
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

/**
 * Build the MCP tool name a Claude Code session sees. The role-specific
 * `allowedTools` list passed to `query()` uses these names.
 */
export function mcpToolName(localName: string): string {
  return `${MCP_TOOL_PREFIX}${localName}`;
}

/**
 * Build an in-process MCP server exposing the supplied tools. Each tool's
 * `execute` is wrapped to:
 *   1. Cast handler args to the tool's typed input (the SDK has already
 *      validated against the same Zod schema before calling).
 *   2. Run the tool against the shared `ctx`.
 *   3. Apply the hard backstop on `data`.
 *   4. Return a CallToolResult with one text block + the `isError` flag.
 */
export function buildEvolvingMcpServer(
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool palette — each tool has its own input shape.
  tools: Tool<any>[],
  ctx: ToolContext,
): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: MCP_SERVER_NAME,
    tools: tools.map((t) => toSdkTool(t, ctx)),
  });
}

/**
 * Exported for tests — exercise the wrapper without going through the full
 * `createSdkMcpServer` pipeline. The handler returned by the SDK's `tool()`
 * helper is what an SDK MCP transport invokes when the agent calls our tool.
 */
// biome-ignore lint/suspicious/noExplicitAny: schema shape is heterogeneous; SDK uses its own constraint.
export function toSdkTool<TInput>(t: Tool<TInput>, ctx: ToolContext): SdkMcpToolDefinition<any> {
  const shape = extractShape(t);
  return sdkTool(t.name, t.description, shape, async (args: unknown) => {
    const result = await t.execute(args as TInput, ctx);
    const data = applyHardBackstop(result.data, t.maxResultSizeChars);
    return {
      content: [{ type: "text" as const, text: data }],
      isError: result.isError,
    };
  });
}

/**
 * The SDK's `tool()` accepts a `ZodRawShape` (the dictionary you'd pass to
 * `z.object`), not a constructed `ZodObject`. Every existing tool in
 * `src/tool/` builds its `inputSchema` as `z.object({...})`, so the shape
 * is exactly `inputSchema.shape`. This helper isolates the cast so that
 * if a tool ever uses a non-object schema, the failure is caught here
 * rather than surfacing as a confusing SDK error.
 */
function extractShape<TInput>(t: Tool<TInput>): z.ZodRawShape {
  const schema = t.inputSchema as unknown as { shape?: z.ZodRawShape };
  if (!schema.shape) {
    throw new Error(
      `Tool '${t.name}' has a non-object inputSchema; SDK MCP tools require a ZodObject.`,
    );
  }
  return schema.shape;
}
