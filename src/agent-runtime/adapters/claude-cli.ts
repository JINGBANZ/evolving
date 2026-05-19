/**
 * `claude-cli` adapter — drives the `claude` CLI as a subprocess with
 * `--output-format=stream-json` and `--settings='<inline json>'` for
 * per-role OS isolation. Per ADR 019, Claude Code's host sandbox
 * (Seatbelt on macOS, bubblewrap on Linux) confines the agent's Bash
 * subprocesses at the kernel level; built-in `Read`/`Edit`/`Write`/
 * `Glob`/`Grep` are gated by Claude Code's permission rules. Evolving's
 * orchestrator-owned palette is no longer wired through.
 *
 * Output: Claude Code emits a JSONL event stream on stdout. The adapter
 * delegates per-line parsing to `./claude-stream.js`'s
 * `parseClaudeStreamLine`, accumulates the events, and reduces them to
 * a final result via `extractFinalResult`.
 *
 * Stall detection: the adapter tracks the timestamp of the most recent
 * non-empty line observed on stdout (parsed or not) and aborts if the
 * gap exceeds {@link STALL_TIMEOUT_MS}. We deliberately treat unparsed
 * lines as proof of life so that pure tool-use loops — which emit JSON
 * kinds `parseClaudeStreamLine` drops — do not trip a false stall.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { AgentActivityEvent, AgentResult, AgentRunOptions, AgentRuntime } from "../types.js";
import { buildClaudeSettings } from "./claude-settings.js";
import {
  type ClaudeStreamEvent,
  extractFinalResult,
  parseClaudeStreamLine,
} from "./claude-stream.js";

/**
 * Default event-stream inactivity threshold for stall detection. Two
 * minutes is short enough to catch real stalls before a 9-minute Worker
 * wall-clock budget burns out, and long enough that a slow tool call
 * (e.g. a project test suite spinning up) does not trip a false alarm.
 */
const STALL_TIMEOUT_MS = 120_000;

/**
 * Injectable seam — defaults to `node:child_process`'s `spawn`. Tests
 * substitute a fake that emits a synthetic stream-json event stream so
 * the adapter can be exercised without a real `claude` binary on PATH.
 */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => ChildProcess;

export interface ClaudeCliRuntimeOptions {
  /** Override the spawn function for tests. */
  spawnFn?: SpawnFn;
  /**
   * Override the path to the Claude binary. Defaults to `claude` (resolved
   * via PATH). Tests pass an absolute path; production passes nothing.
   */
  binary?: string;
  /**
   * Hosts the agent's bash sandbox can reach. Always includes the model
   * API; per-project additions come from `evolving.config.json`
   * `runtime.allowedDomains` (threaded through by `runtimeFromConfig`,
   * which also applies the `["api.anthropic.com"]` fallback when the
   * config field is absent).
   */
  allowedDomains: readonly string[];
  /**
   * Override the event-stream inactivity threshold for stall detection.
   * Defaults to {@link STALL_TIMEOUT_MS}. Tests pass small values to
   * exercise the stall path without waiting two real minutes.
   */
  stallTimeoutMs?: number;
}

export function createClaudeCliRuntime(opts: ClaudeCliRuntimeOptions): AgentRuntime {
  const spawnFn = opts.spawnFn ?? defaultSpawn;
  const binary = opts.binary ?? "claude";
  const stallTimeoutMs = opts.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  return {
    run: (run) =>
      runOnce({
        spawnFn,
        binary,
        allowedDomains: opts.allowedDomains,
        stallTimeoutMs,
        run,
      }),
  };
}

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, [...args], { cwd: options.cwd, signal: options.signal });

interface RunCtx {
  spawnFn: SpawnFn;
  binary: string;
  allowedDomains: readonly string[];
  stallTimeoutMs: number;
  run: AgentRunOptions;
}

async function runOnce(ctx: RunCtx): Promise<AgentResult> {
  const { run } = ctx;
  // Settings are role-derived; the adapter requires a role unlike the
  // legacy SDK-based implementation. Production callers (`runAgent`)
  // always set this; surfacing a clear error is friendlier than letting
  // `buildClaudeSettings` see an undefined role.
  if (!run.role) {
    throw new Error("createClaudeCliRuntime requires AgentRunOptions.role");
  }
  const startedAt = Date.now();
  let settings: object;
  try {
    settings = buildClaudeSettings({
      role: run.role,
      worktreePath: run.workingDir,
      allowedDomains: ctx.allowedDomains,
      logPath: run.logPath,
    });
  } catch (err) {
    // The retrospector arm of `buildClaudeSettings` throws when `logPath`
    // is missing. Surface that as a clean `status: "error"` instead of
    // letting it bubble out as an unhandled rejection — the orchestrator
    // already maps `error` to a crash phase.
    return {
      output: errorMessageOf(err),
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }

  const args = [
    "-p",
    "--output-format=stream-json",
    "--input-format=stream-json",
    // `--print` + `--output-format=stream-json` requires `--verbose` per the
    // Claude CLI's own validation — without it the child exits 1 with
    // "When using --print, --output-format=stream-json requires --verbose"
    // and the cycle records a runtime_error crash before the agent runs.
    "--verbose",
    "--settings",
    JSON.stringify(settings),
    "--system-prompt",
    run.systemPrompt,
  ];

  const abortController = new AbortController();
  // `completed` short-circuits both timers so a queued-but-not-yet-fired
  // callback cannot clobber a successful run after the child closed.
  let completed = false;
  let timedOut = false;
  let stalled = false;
  let aborted = false;
  let lastEventAt = Date.now();
  // Chain the caller-supplied signal FIRST, before any pre-aborted check.
  // Otherwise an abort fired between an entry-point `signal.aborted` check
  // and the `addEventListener` call would be lost: the listener would
  // never install, the child would run to completion, and the status
  // would be reported as `timeout` or `stalled` instead of `aborted`.
  // Registering first then re-checking `signal.aborted` makes the window
  // zero — any abort fired before registration is caught by the
  // post-registration check; any abort after registration fires the
  // listener.
  const onExternalAbort = () => {
    if (completed) return;
    aborted = true;
    abortController.abort();
  };
  run.signal?.addEventListener("abort", onExternalAbort);
  if (run.signal?.aborted) {
    // Listener is already registered; tear it down on the same path
    // the success / fail / abort paths do — and short-circuit before
    // launching a child only to immediately kill it.
    run.signal.removeEventListener("abort", onExternalAbort);
    return {
      output: "",
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "aborted",
    };
  }
  const timer = setTimeout(() => {
    if (completed) return;
    timedOut = true;
    abortController.abort();
  }, run.timeoutMs);
  // Stall detection: poll at half the inactivity threshold so a real
  // stall is caught within `stallTimeoutMs * 1.5` worst-case. Resets
  // implicitly on every parsed event in the stdout `data` handler below.
  const stallChecker = setInterval(
    () => {
      if (completed) return;
      if (Date.now() - lastEventAt > ctx.stallTimeoutMs) {
        stalled = true;
        abortController.abort();
      }
    },
    Math.max(1, Math.floor(ctx.stallTimeoutMs / 2)),
  );

  let child: ChildProcess;
  try {
    child = ctx.spawnFn(ctx.binary, args, {
      cwd: run.workingDir,
      signal: abortController.signal,
    });
  } catch (err) {
    completed = true;
    clearTimeout(timer);
    clearInterval(stallChecker);
    run.signal?.removeEventListener("abort", onExternalAbort);
    return {
      output: errorMessageOf(err),
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      status: "error",
    };
  }

  const events: ClaudeStreamEvent[] = [];
  let stderrBuf = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");

  let stdoutResidue = "";
  child.stdout?.on("data", (chunk: string) => {
    const combined = stdoutResidue + chunk;
    const lines = combined.split("\n");
    stdoutResidue = lines.pop() ?? "";
    for (const line of lines) {
      // Any non-empty line on stdout proves the child is alive. We bump the
      // inactivity timer here rather than only on parsed events because
      // Claude Code emits many stream-json event kinds (`tool_result`,
      // thinking blocks) that `parseClaudeStreamLine` deliberately drops —
      // those still mean the agent is working.
      if (line.length > 0) lastEventAt = Date.now();
      for (const event of parseClaudeStreamLine(line)) {
        events.push(event);
        emitActivity(run.onActivity, event);
      }
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  // Claude Code with `--input-format=stream-json` reads user messages
  // from stdin as JSONL. Write one user-turn line and close stdin so the
  // model sees a complete input.
  const userMsg = JSON.stringify({
    type: "user",
    message: { role: "user", content: run.input },
  });
  child.stdin?.write(`${userMsg}\n`);
  child.stdin?.end();

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  if (stdoutResidue.length > 0) {
    // No `lastEventAt` bump here: this branch only runs after the child
    // has closed, so the stall timer is moot.
    for (const event of parseClaudeStreamLine(stdoutResidue)) {
      events.push(event);
      emitActivity(run.onActivity, event);
    }
  }
  completed = true;
  clearTimeout(timer);
  clearInterval(stallChecker);
  run.signal?.removeEventListener("abort", onExternalAbort);

  const final = extractFinalResult(events);

  // Abort takes precedence over stall / timeout: external cancellation is
  // the most-specific cause when multiple flags fire in a tight race (the
  // internal abortController.abort() chained from the external signal can
  // race the stall checker's next tick). Stall is checked before timeout
  // for the same reason — both can be set together but stall is more
  // specific. In real cycles the wall-clock budget is always larger than
  // `stallTimeoutMs * 1.5`, so these races only surface in tests.
  if (aborted) {
    return {
      output: "",
      tokensUsed: final.tokensUsed,
      durationMs: Date.now() - startedAt,
      status: "aborted",
    };
  }
  if (stalled) {
    return {
      output: "",
      tokensUsed: final.tokensUsed,
      durationMs: Date.now() - startedAt,
      status: "stalled",
    };
  }
  if (timedOut) {
    return {
      output: "",
      tokensUsed: final.tokensUsed,
      durationMs: Date.now() - startedAt,
      status: "timeout",
    };
  }
  if (final.subtype === "success" && exitCode === 0) {
    return {
      output: final.output,
      tokensUsed: final.tokensUsed,
      durationMs: Date.now() - startedAt,
      status: "ok",
    };
  }
  // Surface a diagnostic combining sandbox-violation events and the tail
  // of stderr so the orchestrator's crash-learnings synthesizer has
  // something specific to chew on.
  const reasons =
    final.sandboxViolations.length > 0
      ? final.sandboxViolations.map((v) => `${v.tool}: ${v.message}`).join("; ")
      : final.subtype;
  const stderrTail = stderrBuf.trim().split("\n").slice(-3).join(" | ");
  return {
    output: `claude exited ${exitCode}: ${reasons}${stderrTail.length > 0 ? ` (stderr: ${stderrTail})` : ""}`,
    tokensUsed: final.tokensUsed,
    durationMs: Date.now() - startedAt,
    status: "error",
  };
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Forwards parsed stream events to the caller's activity hook. Only the
 * two kinds the orchestrator cares about are surfaced — system/init,
 * sandbox-violation, and `result` are internal bookkeeping and stay off
 * the activity channel.
 */
function emitActivity(
  onActivity: ((event: AgentActivityEvent) => void) | undefined,
  event: ClaudeStreamEvent,
): void {
  if (!onActivity) return;
  if (event.kind === "assistant-text") {
    onActivity({ kind: "assistant-text", text: event.text });
    return;
  }
  if (event.kind === "tool-use") {
    onActivity({ kind: "tool-use", tool: event.tool, input: event.input });
  }
}
