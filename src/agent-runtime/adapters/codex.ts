/**
 * `codex` adapter — drives the OpenAI Codex CLI as a subprocess via
 * `codex exec --json`. Per ADR 018, Codex brings its own tool palette
 * and OS-level sandbox (Seatbelt on macOS, Landlock on Linux), so the
 * adapter does not inject Evolving's tools and the orchestrator-side
 * `SandboxManager` is unused for the agent's bash. ASRT remains the
 * gate for orchestrator-side spawns (test runner, metrics, setup).
 *
 * Output: Codex's `--json` flag emits a JSONL event stream on stdout.
 * The adapter scans for the final `item.completed` of type `agent_message`
 * (the agent's final text) and the `turn.completed.usage` payload for
 * token counts. Codex doesn't take a system-prompt flag; the adapter
 * prepends the system prompt to the user input, mirroring the convention
 * the survey adapter sketch uses.
 *
 * Per-role sandbox: Scout/Gatekeeper/Retrospector run with `--sandbox=read-only`;
 * Worker runs with `--sandbox=workspace-write`. The role flows in through
 * `AgentRunOptions.role`; if unset (e.g. a test calling the adapter directly
 * without `runAgent`), the safer `read-only` default applies.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type {
  AgentActivityEvent,
  AgentResult,
  AgentRole,
  AgentRunOptions,
  AgentRuntime,
} from "../types.js";

/**
 * Injectable seam — defaults to `node:child_process`'s `spawn`. Tests
 * substitute a fake that yields a synthetic JSONL event stream so the
 * adapter can be exercised without a real `codex` binary on PATH.
 */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => ChildProcess;

export interface CodexRuntimeOptions {
  /** Codex model id (e.g. `"gpt-5-codex"`, `"gpt-5.4"`). */
  model: string;
  /** Override the spawn function for tests. */
  spawnFn?: SpawnFn;
  /**
   * Override the path to the Codex binary. Defaults to `codex` (resolved
   * via PATH). Tests pass an absolute path; production passes nothing.
   */
  binary?: string;
}

export function createCodexRuntime(opts: CodexRuntimeOptions): AgentRuntime {
  const spawnFn = opts.spawnFn ?? defaultSpawn;
  const binary = opts.binary ?? "codex";
  return { run: (run) => runOnceCodex(spawnFn, binary, opts.model, run) };
}

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, [...args], { cwd: options.cwd, signal: options.signal });

async function runOnceCodex(
  spawnFn: SpawnFn,
  binary: string,
  model: string,
  run: AgentRunOptions,
): Promise<AgentResult> {
  const sandbox = sandboxFor(run.role);
  // Codex doesn't accept a system-prompt flag; prepend it to the user input.
  // Mirrors `runtime-backend-survey.md`'s adapter sketch.
  const composedInput = `${run.systemPrompt}\n\n---\n\n${run.input}`;
  const args = [
    "exec",
    "--cd",
    run.workingDir,
    "--model",
    model,
    "--sandbox",
    sandbox,
    "--ephemeral",
    "--json",
    composedInput,
  ];

  const startedAt = Date.now();
  const abortController = new AbortController();
  let completed = false;
  let timedOut = false;
  let aborted = false;
  // Register the external-abort listener FIRST, then re-check
  // `signal.aborted`. This closes the TOCTOU window where an abort fired
  // between an entry-point check and the listener install would be lost
  // — the listener would never run, the child would complete, and the
  // status would be reported as `ok` / `timeout` instead of `aborted`.
  const onExternalAbort = () => {
    if (completed) return;
    aborted = true;
    abortController.abort();
  };
  run.signal?.addEventListener("abort", onExternalAbort);
  if (run.signal?.aborted) {
    run.signal.removeEventListener("abort", onExternalAbort);
    return { output: "", tokensUsed: 0, durationMs: Date.now() - startedAt, status: "aborted" };
  }
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);

  let child: ChildProcess;
  try {
    child = spawnFn(binary, args, { cwd: run.workingDir, signal: abortController.signal });
  } catch (err) {
    completed = true;
    clearTimeout(timer);
    run.signal?.removeEventListener("abort", onExternalAbort);
    return {
      output: errorMessageOf(err),
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }

  const collected: CollectedEvents = { finalText: "", totalTokens: 0, errors: [] };
  let stderrBuf = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");

  let stdoutResidue = "";
  child.stdout?.on("data", (chunk: string) => {
    const combined = stdoutResidue + chunk;
    const lines = combined.split("\n");
    stdoutResidue = lines.pop() ?? "";
    for (const line of lines) consumeJsonlLine(line, collected, run.onActivity);
  });
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  // Drain any final residue line that didn't end with a newline.
  if (stdoutResidue.length > 0) consumeJsonlLine(stdoutResidue, collected, run.onActivity);
  completed = true;
  clearTimeout(timer);
  run.signal?.removeEventListener("abort", onExternalAbort);

  // External abort takes precedence over timeout: when both fired in a
  // tight race, the caller-driven cancel is the more-specific cause.
  if (aborted) {
    return {
      output: "",
      tokensUsed: collected.totalTokens,
      durationMs: Date.now() - startedAt,
      status: "aborted",
    };
  }
  if (timedOut) {
    return {
      output: "",
      tokensUsed: collected.totalTokens,
      durationMs: Date.now() - startedAt,
      status: "timeout",
    };
  }
  if (exitCode === 0) {
    return {
      output: collected.finalText,
      tokensUsed: collected.totalTokens,
      durationMs: Date.now() - startedAt,
      status: "ok",
    };
  }
  // Non-zero exit: surface a diagnostic combining any error events the JSONL
  // stream emitted with the tail of stderr, so the orchestrator's
  // crash-learnings synthesizer has something specific to chew on.
  const reasons = collected.errors.length > 0 ? collected.errors.join("; ") : "no error event";
  const stderrTail = stderrBuf.trim().split("\n").slice(-3).join(" | ");
  return {
    output: `codex exec exited ${exitCode}: ${reasons}${stderrTail.length > 0 ? ` (stderr: ${stderrTail})` : ""}`,
    tokensUsed: collected.totalTokens,
    durationMs: Date.now() - startedAt,
    status: "error",
  };
}

interface CollectedEvents {
  /** Most recent `item.completed` of type `agent_message` text. */
  finalText: string;
  /** Sum of input + output tokens across all `turn.completed` events. */
  totalTokens: number;
  /** Strings from any `error`-typed event. */
  errors: string[];
}

/**
 * Parse one line of Codex's JSONL output stream.
 *
 * Event taxonomy (per `wiki/runtime-backend-survey.md`):
 *   thread.started, turn.started, item.started, item.completed
 *   (item types: agent_message, reasoning, command_execution, file_change,
 *    mcp_tool_call, web_search, plan_update), turn.completed, error.
 *
 * We care about four:
 *   - the final `agent_message` text (item.completed) for the agent output,
 *   - every `turn.completed.usage` for token accounting,
 *   - `error` events for diagnostic surfacing on non-zero exit, and
 *   - `item.started` for tool-style items + `item.completed` for `reasoning`
 *     text, forwarded to `onActivity` so the CLI can stream "what is the
 *     agent doing" lines. Tool-style items fire on `started` (not
 *     `completed`) so the user sees work as it begins, matching the
 *     claude-cli adapter's `tool_use`-on-emit semantics.
 */
function consumeJsonlLine(
  line: string,
  out: CollectedEvents,
  onActivity: ((event: AgentActivityEvent) => void) | undefined,
): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let event: unknown;
  try {
    event = JSON.parse(trimmed);
  } catch {
    // Malformed line — Codex sometimes prints non-JSON setup text. Ignore.
    return;
  }
  if (typeof event !== "object" || event === null) return;
  const e = event as Record<string, unknown>;
  if (e.type === "item.started" && typeof e.item === "object" && e.item !== null) {
    // Return here even when `itemStartedToActivity` declines the item
    // (text-style types, missing `type` field): no other branch below
    // wants `item.started` lines, and falling through would only matter if
    // a future contributor added one. The `agent_message` text path lives
    // exclusively on `item.completed`, not `item.started`.
    const activity = itemStartedToActivity(e.item as Record<string, unknown>);
    if (activity && onActivity) onActivity(activity);
    return;
  }
  if (e.type === "item.completed" && typeof e.item === "object" && e.item !== null) {
    const item = e.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string") {
      out.finalText = item.text;
    } else if (item.type === "reasoning" && typeof item.text === "string" && onActivity) {
      onActivity({ kind: "assistant-text", text: item.text });
    }
    return;
  }
  if (e.type === "turn.completed" && typeof e.usage === "object" && e.usage !== null) {
    const usage = e.usage as Record<string, unknown>;
    const input = numberOr0(usage.input_tokens);
    const output = numberOr0(usage.output_tokens);
    out.totalTokens += input + output;
    return;
  }
  if (e.type === "error") {
    const message = typeof e.message === "string" ? e.message : JSON.stringify(e).slice(0, 200);
    out.errors.push(message);
  }
}

/**
 * Translate an `item.started` payload into a `tool-use` activity event.
 * Returns `null` for text-style items (`agent_message`, `reasoning`) —
 * those are surfaced from `item.completed` instead. The `input` carries
 * every non-bookkeeping field from `item` so the CLI's heuristic
 * formatter can pick a useful one (`command` for shell, primary string
 * for MCP) without per-tool plumbing here.
 */
function itemStartedToActivity(item: Record<string, unknown>): AgentActivityEvent | null {
  const itemType = typeof item.type === "string" ? item.type : "";
  if (itemType.length === 0) return null;
  if (itemType === "agent_message" || itemType === "reasoning") return null;
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === "type" || k === "id" || k === "status") continue;
    input[k] = v;
  }
  return { kind: "tool-use", tool: itemType, input };
}

function numberOr0(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Map a phase role to Codex's `--sandbox` flag. Worker writes within the
 * worktree; everyone else is read-only. An absent role (test direct call,
 * not via `runAgent`) defaults to `read-only` — the safer choice if a
 * caller forgot to thread the phase through.
 */
function sandboxFor(role: AgentRole | undefined): "read-only" | "workspace-write" {
  return role === "worker" ? "workspace-write" : "read-only";
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
