/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Two
 * backends ship: `claude-cli` (drives a Claude Code subprocess via the
 * Claude Agent SDK) and `ai-sdk` (in-process AI SDK call against a
 * provider's native API, using the provider's own API key).
 *
 * Interface contract (from [spec §2](../../wiki/specification.md#2-agent-runtime-interface)):
 *
 *   run({ systemPrompt, input, tools, timeoutMs, workingDir }) → AgentResult
 *
 * with `status: "ok" | "timeout" | "error"`. Schema validation of the
 * agent's structured output is the orchestrator's job, not the runtime's
 * — the runtime returns `output` as a plain string.
 *
 * **Tool palette discipline.** Both backends disable any host built-in
 * tools and surface only Evolving's `Tool<T>[]` — Claude CLI via
 * `mcpServers` + `tools: []`, AI SDK via the explicit `tools` parameter
 * (the SDK has no built-ins to disable). Per
 * [ADR 006](../../wiki/decisions/006-runtime-adapter.md).
 *
 * **Streaming is deferred.** Neither backend parses intermediate tool
 * events; both return only the final aggregate result. Per
 * [ADR 007](../../wiki/decisions/007-defer-streaming-and-loop-detector.md).
 */

import { deepseek } from "@ai-sdk/deepseek";
import type { Options, Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type {
  GenerateTextResult,
  LanguageModel,
  LanguageModelUsage,
  StopCondition,
  ToolSet,
} from "ai";
import { generateText, stepCountIs } from "ai";
import type { Config } from "../schema/config.js";
import type { Tool, ToolContext } from "../tool/types.js";
import { buildAiSdkTools } from "./ai-sdk-tools.js";
import { buildEvolvingMcpServer, MCP_SERVER_NAME, mcpToolName } from "./mcp-server.js";

export interface AgentResult {
  /** The agent's final text output. The orchestrator schema-parses this. */
  output: string;
  /** Total tokens consumed (input + output, summed across model calls). */
  tokensUsed: number;
  /** Wall-clock duration of the run, in milliseconds. */
  durationMs: number;
  /**
   * - `ok` — the agent produced a structured result.
   * - `stalled` — the runtime detected event-stream inactivity past
   *   {@link STALL_TIMEOUT_MS} and aborted. Currently produced by the
   *   `claude-cli` backend only; `ai-sdk` calls `generateText` which has
   *   no intermediate event channel. Distinct from `timeout` so the
   *   orchestrator can distinguish "agent stopped emitting events" from
   *   "wall-clock budget elapsed regardless of activity."
   * - `timeout` — the wall-clock budget timer fired.
   * - `error` — anything else (SDK error, non-stop finishReason, etc.).
   */
  status: "ok" | "stalled" | "timeout" | "error";
}

/**
 * Default event-stream inactivity threshold for stall detection. Two
 * minutes is short enough to catch real stalls before a 9-minute Worker
 * wall-clock budget burns out, and long enough that a slow tool call
 * (e.g. a project test suite spinning up) does not trip a false alarm.
 * The `claude-cli` backend tracks the timestamp of every message in the
 * SDK's stream and aborts if the gap exceeds this value.
 */
export const STALL_TIMEOUT_MS = 120_000;

export interface AgentRunOptions {
  systemPrompt: string;
  input: string;
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool palette per role.
  tools: Tool<any>[];
  timeoutMs: number;
  workingDir: string;
}

export interface AgentRuntime {
  run(opts: AgentRunOptions): Promise<AgentResult>;
}

/**
 * Injectable seam — defaults to the SDK's `query()`. Tests substitute a
 * fake that yields a synthetic message stream so the runtime can be
 * exercised without a real Claude Code subprocess.
 */
export type QueryFn = (params: { prompt: string; options?: Options }) => Query;

export interface ClaudeCliRuntimeOptions {
  /** Override the SDK's `query()` for tests. */
  queryFn?: QueryFn;
  /**
   * Override the event-stream inactivity threshold for stall detection.
   * Defaults to {@link STALL_TIMEOUT_MS}. Tests pass small values to
   * exercise the stall path without waiting two real minutes.
   */
  stallTimeoutMs?: number;
}

export function createClaudeCliRuntime(opts: ClaudeCliRuntimeOptions = {}): AgentRuntime {
  const queryFn = opts.queryFn ?? sdkQuery;
  const stallTimeoutMs = opts.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  return { run: (run) => runOnce(queryFn, stallTimeoutMs, run) };
}

async function runOnce(
  queryFn: QueryFn,
  stallTimeoutMs: number,
  run: AgentRunOptions,
): Promise<AgentResult> {
  const ctx: ToolContext = { cwd: run.workingDir };
  const mcpServer = buildEvolvingMcpServer(run.tools, ctx);
  const allowedTools = run.tools.map((t) => mcpToolName(t.name));

  const abortController = new AbortController();
  const startedAt = Date.now();
  // `completed` short-circuits both timers so a queued-but-not-yet-fired
  // callback cannot clobber a successful run after the for-await loop
  // returned. `timedOut` and `stalled` are set only when the matching
  // tripwire fires before completion.
  let completed = false;
  let timedOut = false;
  let stalled = false;
  let lastEventAt = Date.now();
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);
  // Stall detection: poll at half the inactivity threshold so a real
  // stall is caught within `stallTimeoutMs * 1.5` worst-case. Resets
  // implicitly on every message in the for-await loop below.
  const stallChecker = setInterval(
    () => {
      if (completed) return;
      if (Date.now() - lastEventAt > stallTimeoutMs) {
        stalled = true;
        abortController.abort();
      }
    },
    Math.max(1, Math.floor(stallTimeoutMs / 2)),
  );

  const options: Options = {
    abortController,
    cwd: run.workingDir,
    systemPrompt: run.systemPrompt,
    tools: [],
    mcpServers: { [MCP_SERVER_NAME]: mcpServer },
    allowedTools,
  };

  let result: SDKResultMessage | null = null;
  let caught: unknown = null;
  try {
    const stream = queryFn({ prompt: run.input, options });
    for await (const message of stream) {
      lastEventAt = Date.now();
      if (isResultMessage(message)) result = message;
    }
  } catch (err) {
    caught = err;
  }
  completed = true;
  clearTimeout(timer);
  clearInterval(stallChecker);

  // Stall is checked before timeout: both flags can be set in a tight
  // race, but stall is the more specific signal — "agent stopped emitting
  // events" is more actionable than "wall-clock elapsed." In real cycles
  // the wall-clock budget (`run.timeoutMs`) is always larger than
  // `stallTimeoutMs * 1.5`, so the race only surfaces in tests that pass
  // small overrides.
  if (stalled) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "stalled" };
  }
  if (timedOut) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "timeout" };
  }
  if (caught) {
    // Surface the error message so the orchestrator's crash-learnings
    // synthesizer (spec §6) has a non-empty signal to chew on.
    return {
      output: errorMessageOf(caught),
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }
  if (!result) {
    return {
      output: "",
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }

  return {
    output: result.subtype === "success" ? result.result : errorOutputOf(result),
    tokensUsed: totalTokens(result),
    durationMs: Date.now() - startedAt,
    status: result.subtype === "success" ? "ok" : "error",
  };
}

function isResultMessage(m: { type?: string }): m is SDKResultMessage {
  return m.type === "result";
}

/**
 * Sum the four fields that count against the user's rate-limit budget.
 * Cache-read and cache-creation tokens consume rate-limit volume separately
 * from `input_tokens`, so the cycle's `safety.maxTokensPerCycle` cap must
 * see them too — otherwise a Worker that hits a warm cache appears to use
 * far less than it actually consumed against the subscription quota.
 * `BetaUsage`'s top-line fields are typed non-nullable; the SDK guarantees
 * them on a result message.
 */
function totalTokens(result: SDKResultMessage): number {
  const u = result.usage;
  return (
    u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens
  );
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Pack an error result's diagnostic fields into a single string for the orchestrator. */
function errorOutputOf(result: SDKResultMessage): string {
  if (result.subtype === "success") return "";
  const reasons = result.errors.length > 0 ? result.errors.join("; ") : result.subtype;
  return `agent ended with ${result.subtype}: ${reasons}`;
}

// ---------------------------------------------------------------------------
// `ai-sdk` backend
// ---------------------------------------------------------------------------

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
   * to `MODEL_PROVIDERS` below.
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
      )}. Add the provider to MODEL_PROVIDERS in src/agent-runtime/runtime.ts.`,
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
  const ctx: ToolContext = { cwd: run.workingDir };
  const tools: ToolSet = buildAiSdkTools(run.tools, ctx);
  const stop: StopCondition<ToolSet> = stepCountIs(maxSteps);

  const abortController = new AbortController();
  const startedAt = Date.now();
  // Same `completed` / `timedOut` race-guard pattern as the claude-cli backend
  // — a setTimeout that fires *just after* generateText resolves must not
  // flip status to "timeout" and discard a real result.
  let completed = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);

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
 * Sum the same rate-limit-relevant fields as `totalTokens` (the claude-cli
 * version): non-cached input + cache reads + cache writes + output. AI SDK's
 * `LanguageModelUsage` exposes the cache breakdown via `inputTokenDetails`;
 * `inputTokens` is the *total* input including cached portions, so summing
 * `inputTokens + outputTokens` already covers everything that hit the wire.
 * Each field can be `undefined` if the provider didn't report it.
 */
function aiSdkTotalTokens(usage: LanguageModelUsage): number {
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

/**
 * Construct the right `AgentRuntime` for the configured backend. Called once
 * per `evolving run` invocation; the returned runtime is reused across every
 * cycle's three phases.
 *
 * Note: for `backend: "ai-sdk"`, construction resolves the model id to a
 * provider package (failing fast on an unknown prefix) but does not validate
 * the provider's API key (e.g. `DEEPSEEK_API_KEY`). A missing key surfaces
 * as a `cycle 1: crash` with the auth error in the log — caught by
 * `runOnceAiSdk`'s try/catch around `generateText`.
 */
export function runtimeFromConfig(config: Config): AgentRuntime {
  const r = config.runtime;
  switch (r.backend) {
    case "claude-cli":
      return createClaudeCliRuntime();
    case "ai-sdk":
      return createAiSdkRuntime({ model: r.model, maxSteps: r.maxSteps });
    default: {
      // Exhaustiveness check — if a third backend lands in the schema and
      // nobody updates this switch, TS fails compile here. Matches the
      // `const _exhaustive: never` pattern used in `src/cli.ts`.
      const _exhaustive: never = r;
      throw new Error(`unknown runtime backend: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
