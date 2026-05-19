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

export type AgentRole = "scout" | "worker" | "gatekeeper" | "retrospector" | "pr-writer";

/**
 * Adapter-neutral activity event surfaced to the orchestrator during a
 * run. Fired in real time as the agent narrates or starts tool calls;
 * the CLI uses it to print inline progress under each phase line so the
 * user can see what the agent is doing during multi-minute calls. Not
 * every adapter emits every kind:
 *   - `claude-cli` emits `assistant-text` and `tool-use`.
 *   - `ai-sdk` and `codex` currently emit nothing (no intermediate
 *     event channel they can subscribe to).
 *
 * `input` is the raw, unredacted tool input from the model — adapters
 * surface it as-is; the CLI is responsible for picking out the
 * one-line summary it wants to print.
 */
export type AgentActivityEvent =
  | { kind: "assistant-text"; text: string }
  | { kind: "tool-use"; tool: string; input: Record<string, unknown> };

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
   * - `aborted` — the caller-supplied AbortSignal fired; the child was killed
   *   and no result is available. Distinct from `timeout` / `stalled` (which
   *   are owned by the adapter's own internal timers) so the orchestrator can
   *   distinguish "user cancelled" from "adapter gave up on its own".
   */
  status: "ok" | "stalled" | "timeout" | "error" | "aborted";
}

export interface AgentRunOptions {
  systemPrompt: string;
  input: string;
  /**
   * @deprecated Soft-retired by ADR 019. The claude-cli and codex adapters
   * ignore this field; ai-sdk constructs an empty ToolSet locally. Survives
   * here as a revert-path field until a future cleanup chunk deletes the
   * orchestrator-owned palette modules and drops `@anthropic-ai/claude-agent-sdk`.
   */
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool palette per role.
  tools?: Tool<any>[];
  timeoutMs: number;
  workingDir: string;
  /**
   * Which pipeline phase this run belongs to. Adapters whose sandbox or
   * permission model varies per role (e.g., the `codex` adapter's
   * `--sandbox=read-only|workspace-write` flag) read this to configure
   * the invocation. Adapters that derive scope from the tool palette
   * alone (`claude-cli`, `ai-sdk`) ignore it. Optional so tests that
   * exercise an adapter directly without going through `runAgent` need
   * not synthesize a role; production callers in `runAgent` always set it.
   */
  role?: AgentRole;
  /**
   * Cycle log path the Retrospector reads. The claude-cli adapter widens
   * `sandbox.filesystem.allowRead` to include this path. The orchestrator
   * (`run-agent.ts`) populates it only when `role === "retrospector"`;
   * other roles pass `undefined`. Adapters that don't need log access
   * (Codex, ai-sdk) ignore the field. ADR 019.
   */
  logPath?: string;
  /**
   * Optional real-time activity hook. The adapter calls this synchronously
   * whenever a recognized activity event is parsed from the agent's
   * output stream. The orchestrator threads it from `runCycle` so the CLI
   * can print inline progress (e.g. `· Bash: bun run gate`). Implementations
   * must be cheap and non-throwing — the adapter does not catch.
   */
  onActivity?: (event: AgentActivityEvent) => void;
  /**
   * Optional caller-owned AbortSignal. When provided, the orchestrator (or
   * any other caller) can cancel an in-flight run by aborting the controller
   * the signal belongs to. The adapter chains this signal to its own internal
   * AbortController so the spawned child (or in-process SDK call) is killed
   * promptly. A run cancelled this way returns `status: "aborted"` rather
   * than `stalled` / `timeout`, which are reserved for the adapter's own
   * internal time-based bailouts.
   */
  signal?: AbortSignal;
}

export interface AgentRuntime {
  run(opts: AgentRunOptions): Promise<AgentResult>;
}
