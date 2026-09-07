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

import type { ChildProcess } from "node:child_process";
import { readdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord, numberOr, stringOr } from "../../util/coerce.js";
import { errorMessage } from "../../util/errors.js";
import type {
  AgentActivityEvent,
  AgentResult,
  AgentRole,
  AgentRunOptions,
  AgentRuntime,
} from "../types.js";
import { AbortTimeoutGuard } from "./abort-guard.js";
import { formatExitError, makeResult } from "./result.js";
import { stageSkills } from "./skills-staging.js";
import { defaultSpawn, type SpawnFn, StdoutLineBuffer } from "./spawn.js";

export type { SpawnFn };

export interface CodexRuntimeOptions {
  /**
   * Codex model id (e.g. `"gpt-5-codex"`, `"gpt-5.4"`). Optional: when
   * omitted, the adapter doesn't pass `--model` and codex falls back to
   * whatever model it's configured to use by default — mirroring how the
   * claude-code backend defers model choice to the CLI.
   */
  model?: string;
  /** Override the spawn function for tests. */
  spawnFn?: SpawnFn;
  /**
   * Override the path to the Codex binary. Defaults to `codex` (resolved
   * via PATH). Tests pass an absolute path; production passes nothing.
   */
  binary?: string;
}

/**
 * The real `CODEX_HOME` (where Codex keeps auth + config). Defaults to
 * `$CODEX_HOME`, else `$HOME/.codex`, matching Codex's own resolution.
 */
function realCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex");
}

/**
 * Turn the skills staging dir into a usable `CODEX_HOME`: symlink the real
 * codex home's entries (auth, config, caches) into it so auth/config resolve,
 * leaving its `skills/` (the staged skills) as the only non-mirrored entry —
 * Codex scans `$CODEX_HOME/skills`.
 *
 * We override `CODEX_HOME` rather than `HOME` precisely so `HOME` stays real:
 * the Worker commits via the agent's shell, and git reads the author identity
 * from `~/.gitconfig` — relocating `HOME` to a bare temp dir breaks the commit
 * with "Author identity unknown". Pinning only `CODEX_HOME` keeps git, ssh, and
 * toolchain config intact. Best-effort: a missing real codex home just means no
 * symlinks (Codex would fail auth regardless, the same as a normal run).
 *
 * Writable entries (`sessions/`, `cache/`, the log/state sqlite files) are
 * symlinked too, so during a staged run Codex writes session/log/cache data
 * *through* them into the user's real codex home — intentional, so a staged run
 * leaves its sessions/logs where a normal run would. Don't "fix" this into
 * isolation or that history is lost.
 *
 * `realHome` is injectable for tests; production resolves it via realCodexHome().
 */
export function linkCodexHome(stagingDir: string, realHome: string = realCodexHome()): void {
  let entries: string[];
  try {
    entries = readdirSync(realHome);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === "skills") continue; // staged skills already live here
    try {
      symlinkSync(join(realHome, entry), join(stagingDir, entry));
    } catch {
      // A pre-existing entry name collision or unreadable source is non-fatal:
      // skip it rather than abort the run.
    }
  }
}

export function createCodexRuntime(opts: CodexRuntimeOptions): AgentRuntime {
  const spawnFn = opts.spawnFn ?? defaultSpawn;
  const binary = opts.binary ?? "codex";
  return { run: (run) => runOnceCodex(spawnFn, binary, opts.model, run) };
}

async function runOnceCodex(
  spawnFn: SpawnFn,
  binary: string,
  model: string | undefined,
  run: AgentRunOptions,
): Promise<AgentResult> {
  // Stage this phase's skills into a throwaway dir's `skills/`, which becomes a
  // per-run `CODEX_HOME` (Codex scans `$CODEX_HOME/skills`); `null` when there
  // are no skills. Cleaned up in the `finally` below. See skills-staging.ts.
  const staging = stageSkills(run.skillsDir, "skills");
  try {
    const sandbox = sandboxFor(run.role);
    // Codex doesn't accept a system-prompt flag; prepend it to the user input.
    // Mirrors `runtime-backend-survey.md`'s adapter sketch.
    const composedInput = `${run.systemPrompt}\n\n---\n\n${run.input}`;
    const args = [
      "exec",
      "--cd",
      run.workingDir,
      // `--model` is only passed when configured; omitting it lets codex use
      // its own default model.
      ...(model ? ["--model", model] : []),
      "--sandbox",
      sandbox,
      "--ephemeral",
      "--json",
      composedInput,
    ];

    const startedAt = Date.now();
    const guard = new AbortTimeoutGuard(run.signal, run.timeoutMs);
    if (guard.preAborted) {
      return makeResult(startedAt, "", 0, "aborted");
    }

    // With skills staged, run Codex with CODEX_HOME pointed at the staging dir
    // (which holds `skills/` + symlinks to the real codex home for auth/config).
    // HOME is deliberately left untouched so git/ssh/toolchain config keeps
    // working — see linkCodexHome. No env override on the common (no-skills) path.
    if (staging) linkCodexHome(staging.dir);
    const env = staging ? { ...process.env, CODEX_HOME: staging.dir } : undefined;
    let child: ChildProcess;
    try {
      child = spawnFn(binary, args, { cwd: run.workingDir, signal: guard.abortSignal, env });
    } catch (err) {
      guard.settle();
      return makeResult(startedAt, errorMessage(err), 0, "error");
    }

    // Codex takes its prompt from argv, never from stdin. But `codex exec`
    // (≥0.136) still tries to read stdin whenever stdin isn't a TTY and blocks
    // until EOF ("Reading additional input from stdin..." on its stderr). The
    // shared spawn leaves stdin an open pipe — the claude-code adapter streams
    // its user message over stdin, so the seam can't close it globally — so we
    // close it here. Without this, codex never gets EOF and hangs the entire
    // phase, surfacing only as a timeout with zero tokens and no output.
    child.stdin?.end();

    const collected: CollectedEvents = { finalText: "", totalTokens: 0, errors: [] };
    let stderrBuf = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    const lineBuffer = new StdoutLineBuffer();
    child.stdout?.on("data", (chunk: string) => {
      for (const line of lineBuffer.push(chunk)) consumeJsonlLine(line, collected, run.onActivity);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf += chunk;
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    // Drain any final residue line that didn't end with a newline.
    const residue = lineBuffer.flush();
    if (residue !== null) consumeJsonlLine(residue, collected, run.onActivity);

    const outcome = guard.settle();
    if (outcome === "aborted") {
      return makeResult(startedAt, "", collected.totalTokens, "aborted");
    }
    if (outcome === "timeout") {
      return makeResult(startedAt, "", collected.totalTokens, "timeout");
    }
    if (exitCode === 0) {
      return makeResult(startedAt, collected.finalText, collected.totalTokens, "ok");
    }
    // Non-zero exit: surface a diagnostic combining any error events the JSONL
    // stream emitted with the tail of stderr, so the orchestrator's
    // crash-learnings synthesizer has something specific to chew on.
    const reasons = collected.errors.length > 0 ? collected.errors.join("; ") : "no error event";
    return makeResult(
      startedAt,
      formatExitError("codex exec", exitCode, reasons, stderrBuf),
      collected.totalTokens,
      "error",
    );
  } finally {
    staging?.cleanup();
  }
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
 *     claude-code adapter's `tool_use`-on-emit semantics.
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
  if (!isRecord(event)) return;
  const e = event;
  if (e.type === "item.started" && isRecord(e.item)) {
    // Return here even when `itemStartedToActivity` declines the item
    // (text-style types, missing `type` field): no other branch below
    // wants `item.started` lines, and falling through would only matter if
    // a future contributor added one. The `agent_message` text path lives
    // exclusively on `item.completed`, not `item.started`.
    const activity = itemStartedToActivity(e.item);
    if (activity && onActivity) onActivity(activity);
    return;
  }
  if (e.type === "item.completed" && isRecord(e.item)) {
    const item = e.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      out.finalText = item.text;
    } else if (item.type === "reasoning" && typeof item.text === "string" && onActivity) {
      onActivity({ kind: "assistant-text", text: item.text });
    }
    return;
  }
  if (e.type === "turn.completed" && isRecord(e.usage)) {
    const usage = e.usage;
    const input = numberOr(usage.input_tokens, 0);
    const output = numberOr(usage.output_tokens, 0);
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
  const itemType = stringOr(item.type);
  if (itemType.length === 0) return null;
  if (itemType === "agent_message" || itemType === "reasoning") return null;
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === "type" || k === "id" || k === "status") continue;
    input[k] = v;
  }
  return { kind: "tool-use", tool: itemType, input };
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
