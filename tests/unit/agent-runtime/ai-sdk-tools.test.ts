import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildAiSdkTools,
  ToolExecutionError,
  toAiSdkTool,
} from "../../../src/agent-runtime/ai-sdk-tools.js";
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

// AI SDK's `tool()` returns an object with an `execute` function. Tests
// invoke that directly to exercise the wrapper without driving a full
// `generateText` agent loop.
function getExecute<TInput, TOutput>(t: { execute?: unknown }): (args: TInput) => Promise<TOutput> {
  if (typeof t.execute !== "function") throw new Error("expected an execute function");
  return t.execute as (args: TInput) => Promise<TOutput>;
}

describe("toAiSdkTool", () => {
  test("preserves description and exposes the Zod inputSchema verbatim", () => {
    const inputSchema = z.object({ path: z.string(), offset: z.number().optional() });
    const t = makeTool("readFile", inputSchema, async () => ({ data: "ok", isError: false }));
    const adapted = toAiSdkTool(t, ctx);
    expect(adapted.description).toBe("desc-readFile");
    // AI SDK accepts a Zod schema directly — no shape extraction.
    expect(adapted.inputSchema).toBe(inputSchema);
  });

  test("execute forwards parsed input + ctx and returns the tool's data string", async () => {
    type Seen = { args: unknown; cwd: string };
    const seen: Seen[] = [];
    const t = makeTool<{ value: number }>(
      "echo",
      z.object({ value: z.number() }),
      async (args, c) => {
        seen.push({ args, cwd: c.cwd });
        return { data: `got ${args.value}`, isError: false };
      },
    );
    const adapted = toAiSdkTool(t, ctx);
    const exec = getExecute<{ value: number }, string>(adapted);
    const out = await exec({ value: 7 });
    expect(seen).toEqual([{ args: { value: 7 }, cwd: "/tmp" }]);
    expect(out).toBe("got 7");
  });

  test("throws ToolExecutionError when the underlying tool reports isError: true", async () => {
    const t = makeTool("broken", z.object({}), async () => ({ data: "boom", isError: true }));
    const adapted = toAiSdkTool(t, ctx);
    const exec = getExecute<Record<string, never>, string>(adapted);
    await expect(exec({})).rejects.toBeInstanceOf(ToolExecutionError);
    await expect(exec({})).rejects.toThrow("boom");
  });

  test("applies the per-tool hard backstop after the tool's own size strategy", async () => {
    const big = "x".repeat(200);
    const t = makeTool("big", z.object({}), async () => ({ data: big, isError: false }), 50);
    const adapted = toAiSdkTool(t, ctx);
    const exec = getExecute<Record<string, never>, string>(adapted);
    const out = await exec({});
    expect(out.length).toBeLessThan(big.length);
    expect(out).toContain("hard backstop");
  });

  test("falls back to DEFAULT_MAX_RESULT_SIZE_CHARS when maxResultSizeChars is omitted", async () => {
    const t = makeTool("tiny", z.object({}), async () => ({ data: "small", isError: false }));
    const adapted = toAiSdkTool(t, ctx);
    const exec = getExecute<Record<string, never>, string>(adapted);
    expect(await exec({})).toBe("small");
  });
});

describe("buildAiSdkTools", () => {
  test("keys the resulting ToolSet by tool name", () => {
    const a = makeTool("alpha", z.object({}), async () => ({ data: "a", isError: false }));
    const b = makeTool("beta", z.object({}), async () => ({ data: "b", isError: false }));
    const set = buildAiSdkTools([a, b], ctx);
    expect(Object.keys(set).sort()).toEqual(["alpha", "beta"]);
  });

  test("each entry forwards through to the underlying tool", async () => {
    const t = makeTool<{ n: number }>("doubler", z.object({ n: z.number() }), async (args) => ({
      data: String(args.n * 2),
      isError: false,
    }));
    const set = buildAiSdkTools([t], ctx);
    const exec = getExecute<{ n: number }, string>(set.doubler!);
    expect(await exec({ n: 21 })).toBe("42");
  });
});

describe("ToolExecutionError", () => {
  test("carries the originating tool name", () => {
    const err = new ToolExecutionError("readFile", "ENOENT");
    expect(err.toolName).toBe("readFile");
    expect(err.message).toBe("ENOENT");
    expect(err.name).toBe("ToolExecutionError");
  });
});
