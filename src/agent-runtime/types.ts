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

export type AgentRole = "scout" | "worker" | "gatekeeper" | "retrospector" | "pr-writer";

/**
 * Adapter-neutral activity event surfaced to the orchestrator during a
 * run. Fired in real time as the agent narrates or starts tool calls;
 * the CLI uses it to print inline progress under each phase line so the
 * user can see what the agent is doing during multi-minute calls. Not
 * every adapter emits every kind:
 *   - `claude-code` emits `assistant-text` and `tool-use`.
 *   - `codex` currently emits nothing (no intermediate event channel it
 *     can subscribe to).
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
   *   threshold and aborted. Currently produced by the `claude-code` backend
   *   only — `codex` has no stall detector wired. Distinct from `timeout` so
   *   the orchestrator can distinguish "agent stopped emitting events" from
   *   "wall-clock budget elapsed regardless of activity."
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
  timeoutMs: number;
  workingDir: string;
  /**
   * Which pipeline phase this run belongs to. Each adapter maps it to its
   * host's confinement primitives — the `codex` adapter's
   * `--sandbox=read-only|workspace-write` flag, the `claude-code` adapter's
   * per-role inline `--settings` JSON. Optional so tests that exercise an
   * adapter directly without going through `runAgent` need not synthesize a
   * role; production callers in `runAgent` always set it.
   */
  role?: AgentRole;
  /**
   * Cycle log path the Retrospector reads. The claude-code adapter widens
   * `sandbox.filesystem.allowRead` to include this path. The orchestrator
   * (`run-agent.ts`) populates it only when `role === "retrospector"`;
   * other roles pass `undefined`. Adapters that don't need log access
   * (Codex) ignore the field. ADR 019.
   */
  logPath?: string;
  /**
   * Absolute path to this run's per-phase skills directory
   * (`.evolving/skills/<phase>/`). Set by `runAgent` only for the in-pipeline
   * phases (Scout / Worker / Gatekeeper); `undefined` for the off-pipeline
   * Retrospector / PR-writer and whenever no skills root is configured.
   *
   * Adapters map it to their backend's NATIVE skill-discovery mechanism so a
   * skill's body is loaded on demand (progressive disclosure) rather than
   * injected into the system prompt. Neither CLI loads a skill from an
   * arbitrary path, so each adapter STAGES the phase's skills into a throwaway
   * discovery root and points the backend there (see `skills-staging.ts`):
   *   - `codex` copies them to `<temp>/skills/` and runs `codex exec` with
   *     `CODEX_HOME=<temp>` (verified codex-cli 0.138.0).
   *   - `claude-code` copies them to `<temp>/.claude/skills/` and passes
   *     `--add-dir <temp>` (verified Claude Code v2.1.170).
   * The system prompt is never widened from this field. See the skills wiki
   * (`wiki/skills.md`) for the full mechanism.
   */
  skillsDir?: string;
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
