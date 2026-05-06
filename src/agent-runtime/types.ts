/**
 * Agent runtime types — the contract every backend implements.
 *
 * The interface is consumed by the orchestrator (`run-agent.ts`) and
 * implemented by each adapter under `src/agent-runtime/adapters/*.ts`.
 * Per-adapter implementation detail (subprocess management, in-process
 * SDK calls, stream parsing) lives in those modules; this file is the
 * stable shared surface.
 *
 * Schema validation of the agent's structured output is the orchestrator's
 * job, not the runtime's — `output` is returned as a plain string.
 */

import type { Tool } from "../tool/types.js";

export interface AgentResult {
  /** The agent's final text output. The orchestrator schema-parses this. */
  output: string;
  /** Total tokens consumed (input + output, summed across model calls). */
  tokensUsed: number;
  /** Wall-clock duration of the run, in milliseconds. */
  durationMs: number;
  /**
   * - `ok` — the agent produced a structured result.
   * - `stalled` — the runtime detected event-stream inactivity past its
   *   threshold and aborted. Currently produced by the `claude-cli` backend
   *   only; `ai-sdk` calls `generateText` which has no intermediate event
   *   channel. Distinct from `timeout` so the orchestrator can distinguish
   *   "agent stopped emitting events" from "wall-clock budget elapsed
   *   regardless of activity."
   * - `timeout` — the wall-clock budget timer fired.
   * - `error` — anything else (SDK error, non-stop finishReason, etc.).
   */
  status: "ok" | "stalled" | "timeout" | "error";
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
