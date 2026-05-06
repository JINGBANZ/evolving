/**
 * `claude-cli` adapter — drives a Claude Code subprocess via the Claude
 * Agent SDK. Each phase runs as a fresh subprocess; the in-process MCP
 * server exposes the orchestrator's tool palette and `tools: []` disables
 * every Claude Code built-in (per ADR 006). See `wiki/runtime.md`
 * §"Backend: claude-cli" for the contract.
 *
 * Stall detection: the runtime tracks the timestamp of every message it
 * observes in the SDK's stream and aborts if the gap exceeds
 * {@link STALL_TIMEOUT_MS}.
 */

import type { Options, Query, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { ToolContext } from "../../tool/types.js";
import { buildEvolvingMcpServer, MCP_SERVER_NAME, mcpToolName } from "../mcp-server.js";
import type { AgentResult, AgentRunOptions, AgentRuntime } from "../types.js";

/**
 * Default event-stream inactivity threshold for stall detection. Two
 * minutes is short enough to catch real stalls before a 9-minute Worker
 * wall-clock budget burns out, and long enough that a slow tool call
 * (e.g. a project test suite spinning up) does not trip a false alarm.
 * The runtime tracks the timestamp of every message in the SDK's stream
 * and aborts if the gap exceeds this value.
 */
const STALL_TIMEOUT_MS = 120_000;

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
