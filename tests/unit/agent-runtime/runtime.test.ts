import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  type AgentRunOptions,
  createClaudeCliRuntime,
  type QueryFn,
} from "../../../src/agent-runtime/runtime.js";
import type { Tool } from "../../../src/tool/types.js";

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

interface UsageTokens {
  input?: number;
  output?: number;
  cacheCreate?: number;
  cacheRead?: number;
}

function makeUsage(t: UsageTokens) {
  return {
    input_tokens: t.input ?? 0,
    output_tokens: t.output ?? 0,
    cache_creation_input_tokens: t.cacheCreate ?? 0,
    cache_read_input_tokens: t.cacheRead ?? 0,
  };
}

async function* successStream(text: string, tokens: UsageTokens = { input: 5, output: 7 }) {
  yield {
    type: "result",
    subtype: "success",
    result: text,
    usage: makeUsage(tokens),
  } as const;
}

async function* errorStream(
  subtype:
    | "error_during_execution"
    | "error_max_turns"
    | "error_max_budget_usd" = "error_during_execution",
  errors: string[] = [],
) {
  yield {
    type: "result",
    subtype,
    usage: makeUsage({ input: 1, output: 2 }),
    errors,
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
    expect(options.allowedTools).toEqual(["mcp__evolving__readFile", "mcp__evolving__writeFile"]);
    expect((options.mcpServers as Record<string, unknown>).evolving).toBeDefined();
    expect(options.abortController).toBeInstanceOf(AbortController);
  });

  // ADR 006: every Claude Code built-in must be disabled. The SDK's `tools: []`
  // empty-base-set is the load-bearing lever — anything else (a non-empty
  // array, or `{ type: "preset", preset: "claude_code" }`) silently re-enables
  // Read/Edit/Write/Bash/Grep/Glob/Agent. Don't relax this without an ADR
  // amendment.
  test("ADR 006: tools: [] disables every Claude Code built-in", async () => {
    const { fn, seen } = fakeQuery(() => successStream("answer"));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    await runtime.run(baseOpts());
    const options = seen[0]?.options ?? {};
    expect(options.tools).toEqual([]);
  });

  // ADR 006 + runtime.md "Maintenance invariants": `agents` is a built-in
  // back-door — subagent palettes bypass the parent's `tools: []`. The runtime
  // must not pass it. (If a future change wants subagent dispatch, this test
  // breaking is the prompt to thread `tools: []` through every subagent def.)
  test("ADR 006: runtime never passes the `agents` option", async () => {
    const { fn, seen } = fakeQuery(() => successStream("answer"));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    await runtime.run(baseOpts());
    const options = seen[0]?.options ?? {};
    expect(options.agents).toBeUndefined();
  });
});

describe("createClaudeCliRuntime — output extraction", () => {
  test("ok status returns the result string + summed token usage (cache-aware)", async () => {
    // 100 input + 50 output + 200 cache-create + 80 cache-read = 430.
    // Cache-creation is billed at ~1.25x input rate and cache-read at ~0.1x;
    // both consume rate-limit volume, so safety.maxTokensPerCycle must see them.
    const { fn } = fakeQuery(() =>
      successStream("the answer", { input: 100, output: 50, cacheCreate: 200, cacheRead: 80 }),
    );
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the answer");
    expect(result.tokensUsed).toBe(430);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("error_during_execution subtype maps to status: error with diagnostic output", async () => {
    const { fn } = fakeQuery(() => errorStream("error_during_execution", ["mcp tool crashed"]));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("error_during_execution");
    expect(result.output).toContain("mcp tool crashed");
    expect(result.tokensUsed).toBe(3);
  });

  test("error_max_turns subtype also maps to status: error", async () => {
    const { fn } = fakeQuery(() => errorStream("error_max_turns"));
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    // No errors[] entries — falls back to the subtype as the reason.
    expect(result.output).toContain("error_max_turns");
  });

  test("missing result message maps to status: error with empty output", async () => {
    const { fn } = fakeQuery(async function* () {
      yield { type: "system" } as const;
    });
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
  });

  test("query throwing maps to status: error and surfaces the error message", async () => {
    const { fn } = fakeQuery(() => throwStream());
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("query exploded");
  });

  // The Claude Agent SDK streams cumulative `usage` snapshots — non-result
  // messages can carry their own usage fields, and the terminal `result`
  // message holds the run's final aggregate. The runtime must read only the
  // `result` message's `usage`; summing every usage-bearing event would
  // double-count. This pins last-snapshot-wins against a regression that
  // accumulates intermediate values.
  test("ignores usage on non-result messages; counts only the final result", async () => {
    async function* mixedStream(): AsyncGenerator<unknown> {
      // Two intermediate events that look usage-bearing — a naive `+=` over
      // every `usage` field would yield 100 + 200 + 430 = 730.
      yield { type: "assistant", usage: makeUsage({ input: 100, output: 0 }) } as const;
      yield { type: "assistant", usage: makeUsage({ input: 200, output: 0 }) } as const;
      yield {
        type: "result",
        subtype: "success",
        result: "the answer",
        usage: makeUsage({ input: 100, output: 50, cacheCreate: 200, cacheRead: 80 }),
      } as const;
    }
    const { fn } = fakeQuery(() => mixedStream());
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.tokensUsed).toBe(430);
  });
});

describe("createClaudeCliRuntime — timeout", () => {
  // The timer-callback race: a setTimeout that fires *just after* the for-await
  // loop completed successfully must not flip the status to "timeout" and
  // discard a perfectly good result. The runtime guards via a `completed` flag.
  test("a timer firing after a successful run does not clobber the result", async () => {
    let aborted = false;
    const fn: QueryFn = ((params: {
      prompt: string;
      options?: { abortController?: AbortController };
    }) => {
      params.options?.abortController?.signal.addEventListener("abort", () => {
        aborted = true;
      });
      return successStream("the real answer") as never;
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createClaudeCliRuntime({ queryFn: fn });
    // 1ms timeout but a stream that yields immediately — the timer has likely
    // already been scheduled in the event loop before completion. The guard
    // must short-circuit it.
    const result = await runtime.run(baseOpts({ timeoutMs: 1 }));
    // Wait one event-loop tick to give any queued timer callback a chance to
    // run. If the guard works, status stays "ok"; if not, the late-firing
    // timer flips it to "timeout".
    await new Promise((r) => setTimeout(r, 10));

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the real answer");
    expect(aborted).toBe(false);
  });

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

describe("createClaudeCliRuntime — stall detection", () => {
  test("event-stream inactivity past stallTimeoutMs maps to status: stalled", async () => {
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
    // stallTimeoutMs=40 < timeoutMs=2000 — the stall checker should fire
    // first and we want `status: "stalled"`, not `timeout`.
    const runtime = createClaudeCliRuntime({ queryFn: fn, stallTimeoutMs: 40 });
    const start = Date.now();
    const result = await runtime.run(baseOpts({ timeoutMs: 2_000 }));
    const elapsed = Date.now() - start;

    expect(result.status).toBe("stalled");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    // Caught well before the wall-clock timer would have fired.
    expect(elapsed).toBeLessThan(1_000);
    expect(captured.controller?.signal.aborted).toBe(true);
  });

  test("a stream that keeps emitting messages does not trip the stall checker", async () => {
    // Stream emits one non-result every 15ms across 90ms total, then a result.
    // With stallTimeoutMs=50, no inactivity gap exceeds the threshold.
    async function* heartbeatStream(): AsyncGenerator<unknown> {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 15));
        yield { type: "system" } as const;
      }
      yield {
        type: "result",
        subtype: "success",
        result: "answer",
        usage: makeUsage({ input: 1, output: 1 }),
      } as const;
    }
    const { fn } = fakeQuery(() => heartbeatStream());
    const runtime = createClaudeCliRuntime({ queryFn: fn, stallTimeoutMs: 50 });
    const result = await runtime.run(baseOpts({ timeoutMs: 2_000 }));

    expect(result.status).toBe("ok");
    expect(result.output).toBe("answer");
  });
});
