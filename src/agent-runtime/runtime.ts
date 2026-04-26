/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Two
 * backends ship: `claude-cli` (drives a Claude Code subprocess via the
 * Claude Agent SDK) and `ai-sdk` (in-process Vercel AI SDK call against
 * any provider, defaulting to AI Gateway).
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

import type { Options, Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { GenerateTextResult, LanguageModelUsage, StopCondition, ToolSet } from "ai";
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
  status: "ok" | "timeout" | "error";
}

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
}

export function createClaudeCliRuntime(opts: ClaudeCliRuntimeOptions = {}): AgentRuntime {
  const queryFn = opts.queryFn ?? sdkQuery;
  return { run: (run) => runOnce(queryFn, run) };
}

async function runOnce(queryFn: QueryFn, run: AgentRunOptions): Promise<AgentResult> {
  const ctx: ToolContext = { cwd: run.workingDir };
  const mcpServer = buildEvolvingMcpServer(run.tools, ctx);
  const allowedTools = run.tools.map((t) => mcpToolName(t.name));

  const abortController = new AbortController();
  const startedAt = Date.now();
  // `completed` short-circuits the timer callback so a queued-but-not-yet-fired
  // timer cannot clobber a successful run after the for-await loop returned.
  // `timedOut` is set only when the timer actually fires before completion.
  let completed = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);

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
      if (isResultMessage(message)) result = message;
    }
  } catch (err) {
    caught = err;
  }
  completed = true;
  clearTimeout(timer);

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
   * Model id passed to AI SDK as a string (e.g. `"anthropic/claude-sonnet-4.5"`,
   * `"openai/gpt-5"`). AI SDK routes string models through Vercel AI Gateway by
   * default — set `AI_GATEWAY_API_KEY` (or rely on Vercel OIDC). Direct provider
   * SDKs can be wired by passing a `LanguageModel` instance instead, but the
   * config-driven path keeps surface area narrow.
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

export function createAiSdkRuntime(opts: AiSdkRuntimeOptions): AgentRuntime {
  const generate = opts.generateTextFn ?? generateText;
  const maxSteps = opts.maxSteps ?? DEFAULT_AI_SDK_MAX_STEPS;
  return { run: (run) => runOnceAiSdk(generate, opts.model, maxSteps, run) };
}

async function runOnceAiSdk(
  generate: GenerateTextFn,
  model: string,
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
 * Note: for `backend: "ai-sdk"`, construction does not validate
 * `AI_GATEWAY_API_KEY` (or any provider creds). A missing key surfaces as a
 * `cycle 1: crash` with the auth error in the log — caught by `runOnceAiSdk`'s
 * try/catch around `generateText`.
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
