/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. V1 ships
 * one backend, `claude-cli`, that drives a Claude Code subprocess via the
 * Claude Agent SDK's `query()` and exposes our tool palette via an
 * in-process MCP server.
 *
 * Interface contract (from [spec §2](../../wiki/specification.md#2-agent-runtime-interface)):
 *
 *   run({ systemPrompt, input, tools, timeoutMs, workingDir }) → AgentResult
 *
 * with `status: "ok" | "timeout" | "error"`. Schema validation of the
 * agent's structured output is the orchestrator's job, not the runtime's
 * — the runtime returns `output` as a plain string.
 *
 * **Tool palette discipline.** Every Claude Code built-in is disabled
 * (`tools: []`) — the SDK's empty-base-set option is future-proof against
 * Claude Code adding new built-ins. Our tools come in via `mcpServers`,
 * and `allowedTools` enumerates the role's `mcp__evolving__<name>`
 * entries so the SDK auto-allows them without prompting. Per
 * [ADR 006](../../wiki/decisions/006-runtime-adapter.md).
 *
 * **Streaming is deferred.** V1 doesn't parse intermediate tool events;
 * we collect messages until the final `SDKResultMessage` and return
 * that. Per [ADR 007](../../wiki/decisions/007-defer-streaming-and-loop-detector.md).
 */

import type { Options, Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { Tool, ToolContext } from "../tool/types.js";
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
  let timedOut = false;
  const timer = setTimeout(() => {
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
  try {
    const stream = queryFn({ prompt: run.input, options });
    for await (const message of stream) {
      if (isResultMessage(message)) {
        result = message;
      }
    }
  } catch {
    // The SDK throws on abort and on transport-layer failures; the orchestrator
    // doesn't need the error object — `status: "timeout" | "error"` is enough,
    // and any user-actionable detail belongs in stderr from the SDK itself.
    clearTimeout(timer);
    return {
      output: "",
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: timedOut ? "timeout" : "error",
    };
  }
  clearTimeout(timer);

  if (timedOut) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "timeout" };
  }

  if (!result) {
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "error" };
  }

  return {
    output: result.subtype === "success" ? result.result : "",
    tokensUsed: totalTokens(result),
    durationMs: Date.now() - startedAt,
    status: result.subtype === "success" ? "ok" : "error",
  };
}

function isResultMessage(m: { type?: string }): m is SDKResultMessage {
  return m.type === "result";
}

function totalTokens(result: SDKResultMessage): number {
  const usage = result.usage;
  // BetaUsage uses `input_tokens` + `output_tokens`. Cache reads/writes are not
  // billed against `safety.maxTokensPerCycle` since they are sub-fees on the
  // input side; we sum the two top-line fields the result message guarantees.
  return (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
}
