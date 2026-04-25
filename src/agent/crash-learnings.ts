/**
 * Synthesizes the `learnings` field for a `CrashEntry` per spec §6.
 * Pure, deterministic — given the same `(phase, error)` input it
 * produces the same one-sentence lesson the next Scout will read.
 *
 * Why this lives outside the agent loop: agents produce `learnings` for
 * their own outcomes (Gatekeeper for keep/discard, Scout for idle); a
 * crash by definition means the agent didn't finish, so the orchestrator
 * has to write the `learnings` itself. The shape is keyed on `phase` —
 * each phase has a distinct failure-mode story to tell — and on the
 * Worker phase, the message is sniffed for the three subclass crashes
 * spec §6 calls out (timeout, token-budget, tool-rejection).
 */

import type { CrashEntry } from "../schema/log-entry.js";

type CrashPhase = CrashEntry["phase"];

export function synthesizeCrashLearnings(phase: CrashPhase, error: Error | string): string {
  const message = typeof error === "string" ? error : error.message;
  switch (phase) {
    case "baseline":
    case "test":
      return `Test runner crashed with ${summarize(message)} — the project's own test setup is broken; a human should fix before further cycles can be judged.`;
    case "scout":
      return `Scout produced malformed output (${summarize(message)}) — prompt may need a schema-reminder clause.`;
    case "worker":
      return workerLearnings(message);
    case "diff-classifier":
      return `Diff classifier failed to parse the unified diff (${summarize(message)}) — likely a novel file-type; testFilePatterns or the parser needs an update.`;
    case "gatekeeper":
      return `Gatekeeper produced malformed output (${summarize(message)}) — prompt may need tightening around GatekeeperOutput schema.`;
  }
}

const TIMEOUT_RE = /\btimed out\b|\btimeout\b/i;
const TOKEN_BUDGET_RE = /token\s*budget|maxTokens|exceeded.*token/i;
// Capture the full reason phrase up to " — " or end-of-message, not just the
// first word. "writeFile rejected 'X' as a protected path — …" must yield
// reason = "protected path", not "protected".
const TOOL_REJECTION_RE =
  /(writeFile|deleteFile|runCommand)\s+rejected\s+['"]?([^'"\s]+)['"]?(?:\s+as\s+(?:an?\s+)?(.+?))?(?:\s+—|\s*$)/i;

// TODO: when the orchestrator chunk defines a structured WorkerCrashCause
// (`{ kind: "timeout" } | { kind: "token-budget" } | { kind: "tool-rejection", tool, path, reason } | { kind: "other" }`),
// dispatch on that instead of message-pattern matching here. Sniffing strings
// is a provisional bridge — the orchestrator's throw sites all have the
// structured info already; we just don't have a channel to receive it yet.
function workerLearnings(message: string): string {
  if (TIMEOUT_RE.test(message)) {
    return "Worker phase timed out — task was likely too large or stuck; next Scout should narrow scope.";
  }
  if (TOKEN_BUDGET_RE.test(message)) {
    return "Worker phase exceeded token budget — task was likely too large or stuck; next Scout should narrow scope.";
  }
  const m = TOOL_REJECTION_RE.exec(message);
  if (m) {
    const [, tool, path, reason] = m;
    if (reason) {
      return `${tool} rejected '${path}' as ${reason} — respect boundaries.protectedPaths when proposing edits.`;
    }
    return `${tool} rejected '${path}' — review the tool-layer boundary that triggered the rejection before retrying.`;
  }
  return `Worker phase crashed (${summarize(message)}) — next Scout should narrow scope or try a different approach.`;
}

function summarize(message: string, max = 120): string {
  const cleaned = message.trim().replace(/\s+/g, " ");
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
}
