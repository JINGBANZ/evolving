import { describe, expect, test } from "bun:test";
import type { GenerateTextResult, LanguageModelUsage, ToolSet } from "ai";
import {
  type AgentRunOptions,
  createAiSdkRuntime,
  type GenerateTextFn,
} from "../../../src/agent-runtime/runtime.js";

interface SeenCall {
  model: string;
  system: string | undefined;
  toolNames: string[];
  abortSignal: AbortSignal | undefined;
}

function makeUsage(t: { input?: number; output?: number } = {}): LanguageModelUsage {
  return {
    inputTokens: t.input ?? 0,
    outputTokens: t.output ?? 0,
    totalTokens: (t.input ?? 0) + (t.output ?? 0),
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  };
}

interface BuildResultOpts {
  text?: string;
  finishReason?: GenerateTextResult<ToolSet, never>["finishReason"];
  totalUsage?: LanguageModelUsage;
}

// `totalUsage` is the run's full aggregate — what the runtime reads. `usage`
// (last-step only) is held distinct here so a regression that read it would
// surface as a wrong tokensUsed in any test calling buildResult.
function buildResult(opts: BuildResultOpts = {}): GenerateTextResult<ToolSet, never> {
  return {
    text: opts.text ?? "the answer",
    finishReason: opts.finishReason ?? "stop",
    totalUsage: opts.totalUsage ?? makeUsage({ input: 5, output: 7 }),
    usage: makeUsage({ input: 1, output: 1 }),
  } as unknown as GenerateTextResult<ToolSet, never>;
}

// generateText is heavily overloaded; annotate params with `any` so the test
// seam typechecks without trying to spell out every overload.
type AnyGenerateParams = {
  model: unknown;
  system?: string;
  tools?: Record<string, unknown>;
  abortSignal?: AbortSignal;
};

function fakeGenerate(produce: (params: AnyGenerateParams) => unknown) {
  const seen: SeenCall[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test seam — generateText has many overloads
  const fn: GenerateTextFn = (async (params: AnyGenerateParams) => {
    seen.push({
      model: typeof params.model === "string" ? params.model : "<LanguageModel>",
      system: params.system,
      toolNames: Object.keys(params.tools ?? {}),
      abortSignal: params.abortSignal,
    });
    const out = produce(params);
    if (out instanceof Promise) return await out;
    return out;
    // biome-ignore lint/suspicious/noExplicitAny: test seam — generateText has many overloads
  }) as any;
  return { fn, seen };
}

const baseOpts = (overrides: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  systemPrompt: "you are an agent",
  input: "do the thing",
  timeoutMs: 5_000,
  workingDir: "/tmp/x",
  ...overrides,
});

describe("createAiSdkRuntime — call assembly", () => {
  test("passes model and system prompt to generateText with an empty ToolSet", async () => {
    const { fn, seen } = fakeGenerate(() => buildResult());
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    await runtime.run(baseOpts());

    expect(seen).toHaveLength(1);
    const call = seen[0];
    if (!call) throw new Error("expected one call");
    // The runtime resolves the `provider/model` id to a `LanguageModel`
    // instance before calling generateText (see `resolveModel` in runtime.ts),
    // so the fake records the placeholder rather than the string id.
    expect(call.model).toBe("<LanguageModel>");
    expect(call.system).toBe("you are an agent");
    // Per ADR 019 the ai-sdk adapter no longer threads the orchestrator-supplied
    // palette; it runs with an empty ToolSet pending a future BYOK decision.
    expect(call.toolNames).toEqual([]);
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
  });
});

describe("createAiSdkRuntime — output extraction", () => {
  test("ok status returns the result text + summed token usage", async () => {
    const { fn } = fakeGenerate(() =>
      buildResult({ text: "the answer", totalUsage: makeUsage({ input: 100, output: 50 }) }),
    );
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the answer");
    expect(result.tokensUsed).toBe(150);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("non-stop finishReason maps to status: error with diagnostic output", async () => {
    const { fn } = fakeGenerate(() => buildResult({ text: "partial", finishReason: "tool-calls" }));
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("tool-calls");
    expect(result.output).toContain("partial");
  });

  test("length finishReason (truncated output) also maps to status: error", async () => {
    const { fn } = fakeGenerate(() => buildResult({ finishReason: "length" }));
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("length");
  });

  test("generateText throwing maps to status: error and surfaces the message", async () => {
    const { fn } = fakeGenerate(() => {
      throw new Error("model unreachable");
    });
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toBe("model unreachable");
    expect(result.tokensUsed).toBe(0);
  });

  // AI SDK's `result.totalUsage` is the run's final aggregate across every
  // step the inner tool loop took — `result.usage` is only the *last* step's
  // usage. Reading `usage` instead would under-count multi-step runs; reading
  // both would double-count the last step. Pin that the runtime sources from
  // `totalUsage`.
  test("counts result.totalUsage, not the per-last-step result.usage", async () => {
    const { fn } = fakeGenerate(() => ({
      text: "the answer",
      finishReason: "stop",
      totalUsage: makeUsage({ input: 100, output: 50 }),
      // Last-step-only usage; a regression that read this field would record
      // 4 instead of the run's 150-token total.
      usage: makeUsage({ input: 3, output: 1 }),
    }));
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.tokensUsed).toBe(150);
  });

  test("missing usage fields default to zero rather than NaN", async () => {
    const { fn } = fakeGenerate(() =>
      buildResult({
        totalUsage: {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined,
          inputTokenDetails: {
            noCacheTokens: undefined,
            cacheReadTokens: undefined,
            cacheWriteTokens: undefined,
          },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        },
      }),
    );
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    const result = await runtime.run(baseOpts());
    expect(result.tokensUsed).toBe(0);
  });
});

describe("createAiSdkRuntime — timeout", () => {
  // Mirror the claude-cli timer-callback race test: a setTimeout that fires
  // *just after* generateText resolves must not flip status to "timeout".
  test("a timer firing after a successful run does not clobber the result", async () => {
    let abortObserved = false;
    // biome-ignore lint/suspicious/noExplicitAny: test seam — generateText has many overloads
    const fn: GenerateTextFn = (async (params: AnyGenerateParams) => {
      params.abortSignal?.addEventListener("abort", () => {
        abortObserved = true;
      });
      return buildResult({ text: "the real answer" });
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 1 }));
    await new Promise((r) => setTimeout(r, 10));

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the real answer");
    expect(abortObserved).toBe(false);
  });

  test("trips the AbortController and maps to status: timeout", async () => {
    const captured: { signal: AbortSignal | null } = { signal: null };
    // biome-ignore lint/suspicious/noExplicitAny: test seam — generateText has many overloads
    const fn: GenerateTextFn = (async (params: AnyGenerateParams) => {
      captured.signal = params.abortSignal ?? null;
      return await new Promise((_, reject) => {
        const sig = captured.signal;
        if (!sig) throw new Error("expected abortSignal");
        if (sig.aborted) {
          reject(new Error("AbortError"));
          return;
        }
        sig.addEventListener("abort", () => reject(new Error("AbortError")));
      });
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createAiSdkRuntime({
      model: "deepseek/deepseek-v4",
      generateTextFn: fn,
    });
    const start = Date.now();
    const result = await runtime.run(baseOpts({ timeoutMs: 60 }));
    const elapsed = Date.now() - start;

    expect(result.status).toBe("timeout");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(captured.signal?.aborted).toBe(true);
  });
});

describe("createAiSdkRuntime — external abort", () => {
  test("aborting the caller-supplied signal mid-flight maps to status: aborted", async () => {
    const captured: { signal: AbortSignal | null } = { signal: null };
    const fn: GenerateTextFn = (async (params: AnyGenerateParams) => {
      captured.signal = params.abortSignal ?? null;
      return await new Promise((_, reject) => {
        const sig = captured.signal;
        if (!sig) throw new Error("expected abortSignal");
        if (sig.aborted) {
          reject(new Error("AbortError"));
          return;
        }
        sig.addEventListener("abort", () => reject(new Error("AbortError")));
      });
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const external = new AbortController();
    setTimeout(() => external.abort(), 10);
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000, signal: external.signal }));

    expect(result.status).toBe("aborted");
    expect(result.output).toBe("");
    // The internal signal handed to generateText must itself have flipped
    // to aborted — proves the chain from external -> internal fired.
    expect(captured.signal?.aborted).toBe(true);
  });

  test("entry with an already-aborted signal short-circuits without calling generateText", async () => {
    let calls = 0;
    const fn: GenerateTextFn = (async () => {
      calls += 1;
      return buildResult();
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const external = new AbortController();
    external.abort();
    const result = await runtime.run(baseOpts({ signal: external.signal }));

    expect(result.status).toBe("aborted");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    expect(calls).toBe(0);
  });

  test("abort fired between addEventListener and the post-registration recheck still resolves as aborted", async () => {
    // TOCTOU regression — see the matching test in runtime.test.ts for
    // the full rationale. The adapter registers the abort listener before
    // the pre-aborted check and re-checks `signal.aborted` afterwards so
    // a race-fired abort isn't lost (the listener exists; the recheck
    // observes the now-aborted state and short-circuits).
    let calls = 0;
    const fn: GenerateTextFn = (async () => {
      calls += 1;
      return buildResult();
      // biome-ignore lint/suspicious/noExplicitAny: test seam
    }) as any;
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4", generateTextFn: fn });
    const external = new AbortController();
    const sig = external.signal;
    const origAdd = sig.addEventListener.bind(sig);
    sig.addEventListener = ((type: string, listener: EventListener) => {
      if (type === "abort") {
        origAdd(type, listener);
        external.abort();
        return;
      }
      return origAdd(type, listener);
    }) as typeof sig.addEventListener;

    const result = await runtime.run(baseOpts({ signal: sig }));
    expect(result.status).toBe("aborted");
    expect(calls).toBe(0);
  });
});

describe("createAiSdkRuntime — defaults", () => {
  test("uses sdk generateText when no override is supplied", () => {
    // Just smoke-test that the factory accepts the minimal options shape and
    // returns an AgentRuntime; we don't actually call run() (would hit the
    // network).
    const runtime = createAiSdkRuntime({ model: "deepseek/deepseek-v4" });
    expect(typeof runtime.run).toBe("function");
  });
});
