import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  type AgentRunOptions,
  createClaudeCliRuntime,
  type QueryFn,
} from "../../src/agent-runtime/runtime.js";
import type { Tool } from "../../src/tool/types.js";

function tool(name: string): Tool<Record<string, unknown>> {
  return {
    name,
    description: `${name}-desc`,
    inputSchema: z.object({}) as unknown as z.ZodType<Record<string, unknown>>,
    execute: async () => ({ data: "ok", isError: false }),
  };
}

interface SeenCall {
  prompt: string;
  options: Record<string, unknown> | undefined;
}

function fakeQuery(yieldMessages: () => AsyncIterable<unknown>) {
  const seen: SeenCall[] = [];
  const fn: QueryFn = ((params: { prompt: string; options?: unknown }) => {
    seen.push({ prompt: params.prompt, options: params.options as Record<string, unknown> });
    return yieldMessages() as never;
    // biome-ignore lint/suspicious/noExplicitAny: test seam, the SDK Query type has more methods we don't exercise
  }) as any;
  return { fn, seen };
}

async function* successStream(text: string, tokens = { input: 5, output: 7 }) {
  yield {
    type: "result",
    subtype: "success",
    result: text,
    usage: { input_tokens: tokens.input, output_tokens: tokens.output },
  } as const;
}

async function* errorStream() {
  yield {
    type: "result",
    subtype: "error_during_execution",
    usage: { input_tokens: 1, output_tokens: 2 },
  } as const;
}

function throwStream(): AsyncIterable<unknown> {
  // Intentionally an iterable whose first iteration throws — exercises the
  // runtime's try/catch around the for-await loop without being a generator
  // function (which the lint flags for not yielding).
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return Promise.reject(new Error("query exploded"));
        },
      };
    },
  };
}

async function* hangingStream(controller: AbortController): AsyncGenerator<unknown> {
  // Yield a non-result message and then wait for abort.
  yield { type: "system" } as const;
  await new Promise<void>((_resolve, reject) => {
    if (controller.signal.aborted) {
      reject(new Error("AbortError"));
      return;
    }
    controller.signal.addEventListener("abort", () => {
      reject(new Error("AbortError"));
    });
  });
}

const baseOpts = (overrides: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  systemPrompt: "you are an agent",
  input: "do the thing",
  tools: [tool("readFile"), tool("writeFile")],
  timeoutMs: 5_000,
  workingDir: "/tmp/x",
  ...overrides,
});

describe("createClaudeCliRuntime — argv assembly", () => {
  test("passes input as prompt and wires Options correctly", async () => {
    const { fn, seen } = fakeQuery(() => successStream("answer"));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    await runtime.run(baseOpts());

    expect(seen).toHaveLength(1);
    const call = seen[0];
    if (!call) throw new Error("expected one call");
    expect(call.prompt).toBe("do the thing");

    const options = call.options ?? {};
    expect(options.systemPrompt).toBe("you are an agent");
    expect(options.cwd).toBe("/tmp/x");
    expect(options.tools).toEqual([]); // disable all Claude Code built-ins
    expect(options.allowedTools).toEqual(["mcp__evolving__readFile", "mcp__evolving__writeFile"]);
    expect((options.mcpServers as Record<string, unknown>).evolving).toBeDefined();
    expect(options.abortController).toBeInstanceOf(AbortController);
  });
});

describe("createClaudeCliRuntime — output extraction", () => {
  test("ok status returns the result string + summed token usage", async () => {
    const { fn } = fakeQuery(() => successStream("the answer", { input: 100, output: 50 }));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the answer");
    expect(result.tokensUsed).toBe(150);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("error result subtype maps to status: error with empty output", async () => {
    const { fn } = fakeQuery(() => errorStream());
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(3);
  });

  test("missing result message maps to status: error", async () => {
    const { fn } = fakeQuery(async function* () {
      yield { type: "system" } as const;
    });
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
  });

  test("query throwing maps to status: error (and not timeout)", async () => {
    const { fn } = fakeQuery(() => throwStream());
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("");
  });
});

describe("createClaudeCliRuntime — timeout", () => {
  test("trips the AbortController and maps to status: timeout", async () => {
    const captured: { controller: AbortController | null } = { controller: null };
    const fn: QueryFn = ((params: {
      prompt: string;
      options?: { abortController?: AbortController };
    }) => {
      captured.controller = params.options?.abortController ?? null;
      const ctrl = captured.controller;
      if (!ctrl) throw new Error("expected AbortController in options");
      return hangingStream(ctrl) as never;
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const start = Date.now();
    const result = await runtime.run(baseOpts({ timeoutMs: 60 }));
    const elapsed = Date.now() - start;

    expect(result.status).toBe("timeout");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(captured.controller?.signal.aborted).toBe(true);
  });
});
