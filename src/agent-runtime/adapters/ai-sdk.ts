/**
 * `ai-sdk` adapter — calls Vercel AI SDK v6's `generateText` in-process
 * against any wired provider (currently `@ai-sdk/deepseek`). The adapter
 * resolves a `<provider>/<model>` string id to a provider-native package
 * via {@link MODEL_PROVIDERS} and reads the provider's API key from the
 * environment (e.g. `DEEPSEEK_API_KEY`). See `wiki/runtime.md`
 * §"Backend: ai-sdk" for the contract.
 *
 * AI SDK has no built-in tools and, per ADR 019, no longer threads the
 * orchestrator-supplied palette either — the adapter currently runs with
 * an empty `ToolSet`. The "drop ai-sdk entirely vs. resurface as canonical
 * BYOK" decision is deferred to a future ADR.
 */

import { deepseek } from "@ai-sdk/deepseek";
import type {
  GenerateTextResult,
  LanguageModel,
  LanguageModelUsage,
  StopCondition,
  ToolSet,
} from "ai";
import { generateText, stepCountIs } from "ai";
import type { AgentResult, AgentRunOptions, AgentRuntime } from "../types.js";

/**
 * Injectable seam — defaults to the AI SDK's `generateText`. Tests substitute
 * a fake that returns a synthetic `GenerateTextResult` so the runtime can be
 * exercised without making a real model call.
 */
export type GenerateTextFn = typeof generateText;

export interface AiSdkRuntimeOptions {
  /**
   * `provider/model` id (e.g. `"deepseek/deepseek-v4"`). The runtime resolves
   * the prefix to a provider-native `@ai-sdk/<provider>` package and uses the
   * provider's own API key from the environment (e.g. `DEEPSEEK_API_KEY`).
   * Adding a new provider means installing its package and adding an entry
   * to {@link MODEL_PROVIDERS} below.
   */
  model: string;
  /**
   * Maximum step count for the inner tool-calling loop. AI SDK defaults
   * `stopWhen` to `stepCountIs(1)` — i.e. no tool loop at all — so any
   * tool-using agent must override it. 50 gives Worker phases enough headroom
   * for many small edits; the orchestrator's `timeoutMs` remains the outer bound.
   */
  maxSteps?: number;
  /** Override `generateText` for tests. */
  generateTextFn?: GenerateTextFn;
}

const DEFAULT_AI_SDK_MAX_STEPS = 50;

/**
 * Provider registry. Each entry maps a `provider/` prefix to a factory that
 * turns the trailing `<model>` segment into a `LanguageModel` instance from
 * the corresponding `@ai-sdk/<provider>` package. Provider keys (e.g.
 * `DEEPSEEK_API_KEY`) are read from `process.env` by the package itself.
 *
 * Adding a provider:
 *   1. `bun add @ai-sdk/<provider>`.
 *   2. Add `<prefix>: (m) => provider(m)` to this map.
 *   3. Optionally add a preset to `AI_SDK_MODEL_PRESETS` in `src/cli/init.ts`.
 */
interface ProviderEntry {
  /** Build a `LanguageModel` instance for this provider's `<model>` tail. */
  factory: (model: string) => LanguageModel;
  /** Environment variable the provider package reads its API key from. */
  envVar: string;
}

const MODEL_PROVIDERS: Record<string, ProviderEntry> = {
  deepseek: { factory: (m) => deepseek(m), envVar: "DEEPSEEK_API_KEY" },
};

/**
 * Look up the env var the provider behind `modelId` expects (e.g.
 * `DEEPSEEK_API_KEY` for `deepseek/...`). Returns `null` for prefixes the
 * runtime doesn't know — callers can fall back to a generic prompt.
 */
export function providerEnvVarFor(modelId: string): string | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0) return null;
  const entry = MODEL_PROVIDERS[modelId.slice(0, slash)];
  return entry ? entry.envVar : null;
}

export class UnknownProviderError extends Error {
  constructor(modelId: string, supported: readonly string[]) {
    super(
      `unknown provider in model id '${modelId}' — supported providers: ${supported.join(
        ", ",
      )}. Add the provider to MODEL_PROVIDERS in src/agent-runtime/adapters/ai-sdk.ts.`,
    );
    this.name = "UnknownProviderError";
  }
}

/**
 * Map a `provider/model` string to a `LanguageModel` instance. Throws
 * `UnknownProviderError` for prefixes the runtime doesn't know how to wire —
 * surfacing as an init/preflight error rather than a cryptic auth failure
 * partway through cycle 1.
 */
export function resolveModel(modelId: string): LanguageModel {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) {
    throw new UnknownProviderError(modelId, Object.keys(MODEL_PROVIDERS));
  }
  const provider = modelId.slice(0, slash);
  const model = modelId.slice(slash + 1);
  const entry = MODEL_PROVIDERS[provider];
  if (!entry) {
    throw new UnknownProviderError(modelId, Object.keys(MODEL_PROVIDERS));
  }
  return entry.factory(model);
}

export function createAiSdkRuntime(opts: AiSdkRuntimeOptions): AgentRuntime {
  const generate = opts.generateTextFn ?? generateText;
  const maxSteps = opts.maxSteps ?? DEFAULT_AI_SDK_MAX_STEPS;
  // Resolve eagerly so an unknown provider fails fast at construction, not
  // partway into the first cycle's first phase.
  const resolved = resolveModel(opts.model);
  return { run: (run) => runOnceAiSdk(generate, resolved, maxSteps, run) };
}

async function runOnceAiSdk(
  generate: GenerateTextFn,
  model: LanguageModel,
  maxSteps: number,
  run: AgentRunOptions,
): Promise<AgentResult> {
  // ai-sdk no longer threads the orchestrator-supplied palette per ADR 019.
  // The "drop ai-sdk entirely vs. resurface as BYOK" decision is deferred to
  // a future ADR; the adapter currently runs with an empty ToolSet.
  const tools: ToolSet = {};
  const stop: StopCondition<ToolSet> = stepCountIs(maxSteps);

  const startedAt = Date.now();
  // Caller-supplied signal may already be aborted by the time we're invoked.
  // Short-circuit before kicking off generateText so we don't initiate a
  // request only to immediately abort it.
  if (run.signal?.aborted) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "aborted" };
  }

  const abortController = new AbortController();
  // Same `completed` / `timedOut` race-guard pattern as the claude-cli backend
  // — a setTimeout that fires *just after* generateText resolves must not
  // flip status to "timeout" and discard a real result.
  let completed = false;
  let timedOut = false;
  let aborted = false;
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);
  // Chain the caller-supplied signal into our internal controller so an
  // external abort propagates into generateText's `abortSignal`. The
  // listener is removed on the same path that clears the timer to avoid
  // leaking against a long-lived orchestrator-scoped signal.
  const onExternalAbort = () => {
    if (completed) return;
    aborted = true;
    abortController.abort();
  };
  run.signal?.addEventListener("abort", onExternalAbort);

  let result: GenerateTextResult<ToolSet, never> | null = null;
  let caught: unknown = null;
  try {
    result = await generate({
      model,
      system: run.systemPrompt,
      prompt: run.input,
      tools,
      stopWhen: stop,
      abortSignal: abortController.signal,
    });
  } catch (err) {
    caught = err;
  }
  completed = true;
  clearTimeout(timer);
  run.signal?.removeEventListener("abort", onExternalAbort);

  // External abort takes precedence over timeout / error: if both fired in
  // a tight race (timer and external abort within the same microtask), the
  // caller-driven cancel is the more-specific cause.
  if (aborted) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "aborted" };
  }
  if (timedOut) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "timeout" };
  }
  if (caught) {
    return {
      output: errorMessageOf(caught),
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }
  if (!result) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "error" };
  }

  // `finishReason === "stop"` means the model decided it's done. `length`
  // means truncated output, `tool-calls` means the step cap fired before the
  // model emitted a final answer — both leave the orchestrator without a
  // schema-parseable verdict, so surface as error with diagnostic.
  const ok = result.finishReason === "stop";
  return {
    output: ok
      ? result.text
      : `agent ended with finishReason=${result.finishReason}: ${result.text}`,
    tokensUsed: aiSdkTotalTokens(result.totalUsage),
    durationMs: Date.now() - startedAt,
    status: ok ? "ok" : "error",
  };
}

/**
 * Sum the same rate-limit-relevant fields as the claude-cli backend's
 * token sum: non-cached input + cache reads + cache writes + output. AI SDK's
 * `LanguageModelUsage` exposes the cache breakdown via `inputTokenDetails`;
 * `inputTokens` is the *total* input including cached portions, so summing
 * `inputTokens + outputTokens` already covers everything that hit the wire.
 * Each field can be `undefined` if the provider didn't report it.
 */
function aiSdkTotalTokens(usage: LanguageModelUsage): number {
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
