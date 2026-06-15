/**
 * `claude-code` adapter — drives the `claude` CLI as a subprocess with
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

import type { ChildProcess } from "node:child_process";
import { errorMessage } from "../../util/errors.js";
import type { AgentActivityEvent, AgentResult, AgentRunOptions, AgentRuntime } from "../types.js";
import { buildClaudeSettings } from "./claude-settings.js";
import {
  type ClaudeStreamEvent,
  extractFinalResult,
  parseClaudeStreamLine,
} from "./claude-stream.js";
import { formatExitError, makeResult } from "./result.js";
import { stageSkills } from "./skills-staging.js";
import { defaultSpawn, type SpawnFn, StdoutLineBuffer } from "./spawn.js";
import { StallDetector } from "./stall-detector.js";

export type { SpawnFn };

/**
 * Default event-stream inactivity threshold for stall detection. Two
 * minutes is short enough to catch real stalls before a 9-minute Worker
 * wall-clock budget burns out, and long enough that a slow tool call
 * (e.g. a project test suite spinning up) does not trip a false alarm.
 */
const STALL_TIMEOUT_MS = 120_000;

export interface ClaudeCodeRuntimeOptions {
  /** Override the spawn function for tests. */
  spawnFn?: SpawnFn;
  /**
   * Override the path to the Claude binary. Defaults to `claude` (resolved
   * via PATH). Tests pass an absolute path; production passes nothing.
   */
  binary?: string;
  /**
   * Hosts the agent's bash sandbox can reach. Always includes the model
   * API; per-project additions come from `.evolving/config.json`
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

export function createClaudeCodeRuntime(opts: ClaudeCodeRuntimeOptions): AgentRuntime {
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
    throw new Error("createClaudeCodeRuntime requires AgentRunOptions.role");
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
    return makeResult(startedAt, errorMessage(err), 0, "error");
  }

  // Stage this phase's skills into a throwaway dir laid out as
  // `<dir>/.claude/skills/`, exposed via `--add-dir`. Claude Code discovers
  // skills under an added directory's `.claude/skills/` and surfaces them to
  // the model in headless `-p` mode (verified v2.1.170) — without any
  // system-prompt injection, the whole point of the design (see `wiki/skills.md`). `null`
  // when there are no skills; the temp dir is removed in the `finally` that
  // wraps the rest of this function. The skills never touch the system prompt.
  const staging = stageSkills(run.skillsDir, ".claude/skills");
  try {
    const args = [
      "-p",
      "--output-format=stream-json",
      "--input-format=stream-json",
      // `--print` + `--output-format=stream-json` requires `--verbose` per the
      // Claude Code's own validation — without it the child exits 1 with
      // "When using --print, --output-format=stream-json requires --verbose"
      // and the cycle records a runtime_error crash before the agent runs.
      "--verbose",
      ...(staging ? ["--add-dir", staging.dir] : []),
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
    let aborted = false;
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
      return makeResult(startedAt, "", 0, "aborted");
    }
    const timer = setTimeout(() => {
      if (completed) return;
      timedOut = true;
      abortController.abort();
    }, run.timeoutMs);
    // Stall detection: abort if the stdout event stream goes silent past the
    // inactivity threshold. Bumped on every proof-of-life line in the stdout
    // `data` handler below.
    const stallDetector = new StallDetector(ctx.stallTimeoutMs, () => {
      abortController.abort();
    });

    // Single teardown for both the spawn-error path and the post-close path:
    // mark the run complete (short-circuiting any queued timer callback),
    // clear both timers, and detach the external-abort listener. Kept in one
    // closure so the two call sites cannot drift apart.
    const teardown = () => {
      completed = true;
      clearTimeout(timer);
      stallDetector.stop();
      run.signal?.removeEventListener("abort", onExternalAbort);
    };

    let child: ChildProcess;
    try {
      child = ctx.spawnFn(ctx.binary, args, {
        cwd: run.workingDir,
        signal: abortController.signal,
      });
    } catch (err) {
      teardown();
      return makeResult(startedAt, errorMessage(err), 0, "error");
    }

    const events: ClaudeStreamEvent[] = [];
    let stderrBuf = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    const lineBuffer = new StdoutLineBuffer();
    child.stdout?.on("data", (chunk: string) => {
      for (const line of lineBuffer.push(chunk)) {
        // Any non-empty line on stdout proves the child is alive. We bump the
        // inactivity timer here rather than only on parsed events because
        // Claude Code emits many stream-json event kinds (`tool_result`,
        // thinking blocks) that `parseClaudeStreamLine` deliberately drops —
        // those still mean the agent is working.
        if (line.length > 0) stallDetector.bump();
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
    const residue = lineBuffer.flush();
    if (residue !== null) {
      // No `stallDetector.bump()` here: this branch only runs after the child
      // has closed, so the stall timer is moot.
      for (const event of parseClaudeStreamLine(residue)) {
        events.push(event);
        emitActivity(run.onActivity, event);
      }
    }
    teardown();

    const final = extractFinalResult(events);

    // Abort takes precedence over stall / timeout: external cancellation is
    // the most-specific cause when multiple flags fire in a tight race (the
    // internal abortController.abort() chained from the external signal can
    // race the stall checker's next tick). Stall is checked before timeout
    // for the same reason — both can be set together but stall is more
    // specific. In real cycles the wall-clock budget is always larger than
    // `stallTimeoutMs * 1.5`, so these races only surface in tests.
    if (aborted) {
      return makeResult(startedAt, "", final.tokensUsed, "aborted");
    }
    if (stallDetector.isStalled) {
      return makeResult(startedAt, "", final.tokensUsed, "stalled");
    }
    if (timedOut) {
      return makeResult(startedAt, "", final.tokensUsed, "timeout");
    }
    if (final.subtype === "success" && exitCode === 0) {
      return makeResult(startedAt, final.output, final.tokensUsed, "ok");
    }
    // Surface a diagnostic combining sandbox-violation events and the tail
    // of stderr so the orchestrator's crash-learnings synthesizer has
    // something specific to chew on.
    const reasons =
      final.sandboxViolations.length > 0
        ? final.sandboxViolations.map((v) => `${v.tool}: ${v.message}`).join("; ")
        : final.subtype;
    return makeResult(
      startedAt,
      formatExitError("claude", exitCode, reasons, stderrBuf),
      final.tokensUsed,
      "error",
    );
  } finally {
    // Single exit for the staged temp dir — covers every return plus any
    // unexpected throw in the post-spawn setup. `teardown()` still owns the
    // timers/listeners. `cleanup()` (rmSync force) is idempotent.
    staging?.cleanup();
  }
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
