import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildEvolvingMcpServer,
  MCP_SERVER_NAME,
  MCP_TOOL_PREFIX,
  mcpToolName,
  toSdkTool,
} from "../../../src/agent-runtime/mcp-server.js";
import type { Tool, ToolContext } from "../../../src/tool/types.js";

const ctx: ToolContext = { cwd: "/tmp" };

function makeTool<TInput extends Record<string, unknown>>(
  name: string,
  inputSchema: z.ZodObject<z.ZodRawShape>,
  execute: Tool<TInput>["execute"],
  maxResultSizeChars?: number,
): Tool<TInput> {
  return {
    name,
    description: `desc-${name}`,
    inputSchema: inputSchema as unknown as z.ZodType<TInput>,
    execute,
    ...(maxResultSizeChars !== undefined ? { maxResultSizeChars } : {}),
  };
}

describe("mcpToolName", () => {
  test("prefixes the tool name with the evolving MCP namespace", () => {
    expect(mcpToolName("readFile")).toBe(`${MCP_TOOL_PREFIX}readFile`);
    expect(MCP_TOOL_PREFIX).toBe(`mcp__${MCP_SERVER_NAME}__`);
  });
});

describe("toSdkTool", () => {
  test("preserves name + description, exposes the raw shape as inputSchema", () => {
    const tool = makeTool(
      "readFile",
      z.object({ path: z.string(), offset: z.number().optional() }),
      async () => ({ data: "ok", isError: false }),
    );
    const def = toSdkTool(tool, ctx);
    expect(def.name).toBe("readFile");
    expect(def.description).toBe("desc-readFile");
    // SDK requires a ZodRawShape, not a constructed ZodObject.
    expect(def.inputSchema.path).toBeDefined();
    expect(def.inputSchema.offset).toBeDefined();
  });

  test("handler forwards parsed input + ctx and wraps the result as a CallToolResult", async () => {
    type Seen = { args: unknown; cwd: string };
    const seen: Seen[] = [];
    const tool = makeTool<{ value: number }>(
      "echo",
      z.object({ value: z.number() }),
      async (args, c) => {
        seen.push({ args, cwd: c.cwd });
        return { data: `got ${args.value}`, isError: false };
      },
    );
    const def = toSdkTool(tool, ctx);

    const result = await def.handler({ value: 7 }, undefined as unknown);
    expect(seen).toEqual([{ args: { value: 7 }, cwd: "/tmp" }]);
    expect(result.isError).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "got 7" }]);
  });

  test("handler propagates isError: true from the underlying tool", async () => {
    const tool = makeTool("broken", z.object({}), async () => ({ data: "boom", isError: true }));
    const def = toSdkTool(tool, ctx);
    const result = await def.handler({}, undefined as unknown);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "boom" }]);
  });

  test("applies the per-tool hard backstop after the tool's own strategy", async () => {
    const big = "x".repeat(200);
    const tool = makeTool(
      "big",
      z.object({}),
      async () => ({ data: big, isError: false }),
      50, // maxResultSizeChars
    );
    const def = toSdkTool(tool, ctx);
    const result = await def.handler({}, undefined as unknown);
    const content = result.content[0];
    if (!content || content.type !== "text") throw new Error("expected text content");
    expect(content.text.length).toBeLessThan(big.length);
    expect(content.text).toContain("hard backstop");
  });

  test("falls back to DEFAULT_MAX_RESULT_SIZE_CHARS when maxResultSizeChars is omitted", async () => {
    const tool = makeTool("tiny", z.object({}), async () => ({ data: "small", isError: false }));
    const def = toSdkTool(tool, ctx);
    const result = await def.handler({}, undefined as unknown);
    const content = result.content[0];
    if (!content || content.type !== "text") throw new Error("expected text content");
    expect(content.text).toBe("small");
  });

  test("throws a clear error when a tool's inputSchema is not a ZodObject", () => {
    const badTool: Tool<string> = {
      name: "weird",
      description: "non-object input",
      inputSchema: z.string() as unknown as z.ZodType<string>,
      execute: async () => ({ data: "", isError: false }),
    };
    expect(() => toSdkTool(badTool, ctx)).toThrow(/'weird' has a non-object inputSchema/);
  });
});

describe("buildEvolvingMcpServer", () => {
  test("registers all supplied tools under the evolving MCP server", () => {
    const t1 = makeTool("a", z.object({}), async () => ({ data: "a", isError: false }));
    const t2 = makeTool("b", z.object({}), async () => ({ data: "b", isError: false }));
    const server = buildEvolvingMcpServer([t1, t2], ctx) as { name?: string };
    expect(server.name).toBe(MCP_SERVER_NAME);
  });
});
