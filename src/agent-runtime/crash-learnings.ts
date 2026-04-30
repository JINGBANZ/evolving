/**
 * Classifies a cycle crash into both:
 *   - a machine-readable `crashReason` enum (for the Retrospector and
 *     external clustering), and
 *   - a one-sentence `learnings` string (for the next Scout to read).
 *
 * Pure and deterministic — given the same `(phase, cause)` input it
 * produces the same classification.
 *
 * Why this lives outside the agent loop: agents produce `learnings`
 * for their own outcomes (Gatekeeper for keep/discard, Scout for
 * idle). A crash by definition means the agent didn't finish, so the
 * orchestrator has to synthesize the entry itself.
 *
 * The dispatch is keyed on `(phase, cause.kind)`. The orchestrator
 * already has the structured cause at every throw site — there is no
 * string-sniffing here.
 */

import type { CrashEntry, CrashReason } from "../schema/log-entry.js";

type CrashPhase = CrashEntry["phase"];

/**
 * Structured cause supplied by the orchestrator at a crash site.
 *
 * - `stalled` — the runtime detected event-stream inactivity past
 *   `STALL_TIMEOUT_MS` and aborted. Distinct from `timed_out`: stall
 *   fires when the agent stops emitting events, timeout fires when the
 *   wall-clock budget elapses regardless of activity.
 * - `timed_out` — the runtime fired its abort timer.
 * - `token_budget_exhausted` — `safety.maxTokensPerCycle` was crossed
 *   after the named phase returned.
 * - `schema_invalid` — agent's structured output failed Zod validation
 *   even after the one-shot retry.
 * - `runtime_error` — anything else: SDK error, baseline-test exit
 *   non-zero, gateway flake, unexpected exception inside the loop.
 *   `message` is preserved so the `error` field on the log entry has
 *   actionable detail.
 */
export type CrashCause =
  | { kind: "stalled" }
  | { kind: "timed_out" }
  | { kind: "token_budget_exhausted" }
  | { kind: "schema_invalid"; rawOutput: string; zodError: string }
  | { kind: "runtime_error"; message: string };

export interface CrashClassification {
  reason: CrashReason;
  learnings: string;
}

export function synthesizeCrashLearnings(
  phase: CrashPhase,
  cause: CrashCause,
): CrashClassification {
  switch (cause.kind) {
    case "stalled":
      return {
        reason: "stalled",
        learnings: stalledLearnings(phase),
      };
    case "timed_out":
      return {
        reason: "timed_out",
        learnings: timedOutLearnings(phase),
      };
    case "token_budget_exhausted":
      return {
        reason: "token_budget_exhausted",
        learnings: tokenBudgetLearnings(phase),
      };
    case "schema_invalid":
      return {
        reason: "schema_invalid",
        learnings: schemaInvalidLearnings(phase, cause.zodError),
      };
    case "runtime_error":
      return {
        reason: "runtime_error",
        learnings: runtimeErrorLearnings(phase, cause.message),
      };
    default: {
      // Exhaustiveness check — if a future contributor adds a new
      // CrashCause kind without updating this switch, the `never`
      // assertion fails at compile time and at runtime.
      const exhaustive: never = cause;
      throw new Error(
        `synthesizeCrashLearnings: unreachable cause kind: ${JSON.stringify(exhaustive)}`,
      );
    }
  }
}

function stalledLearnings(phase: CrashPhase): string {
  if (phase === "worker") {
    return "Worker phase stalled — no agent events for the inactivity threshold; the runtime aborted. Likely a stuck inference or tool-loop; next Scout should narrow scope or try a different angle.";
  }
  return `${capitalize(phase)} phase stalled — agent stopped emitting events past the inactivity threshold; runtime aborted. Often transient (gateway hang); expect retry on next cycle.`;
}

function timedOutLearnings(phase: CrashPhase): string {
  if (phase === "worker") {
    return "Worker phase timed out — task was likely too large or stuck; next Scout should narrow scope.";
  }
  return `${capitalize(phase)} phase timed out — the agent did not finish before the time budget; next Scout should narrow scope or expect the same again.`;
}

function tokenBudgetLearnings(phase: CrashPhase): string {
  if (phase === "worker") {
    return "Worker phase exceeded token budget — task was likely too large or stuck; next Scout should narrow scope.";
  }
  return `${capitalize(phase)} phase exceeded token budget — the agent burned the cycle's token cap; next Scout should narrow scope or expect the same again.`;
}

function schemaInvalidLearnings(phase: CrashPhase, zodError: string): string {
  const summary = summarize(zodError);
  switch (phase) {
    case "scout":
      return `Scout produced malformed output (${summary}) — prompt may need a schema-reminder clause.`;
    case "gatekeeper":
      return `Gatekeeper produced malformed output (${summary}) — prompt may need tightening around GatekeeperOutput schema.`;
    default:
      return `Agent in ${phase} phase produced malformed output (${summary}) — prompt may need a schema-reminder clause.`;
  }
}

const TOOL_REJECTION_RE =
  /(writeFile|deleteFile|runCommand)\s+rejected\s+['"]?([^'"\s]+)['"]?(?:\s+as\s+(?:an?\s+)?(.+?))?(?:\s+—|\s*$)/i;

function runtimeErrorLearnings(phase: CrashPhase, message: string): string {
  switch (phase) {
    case "baseline":
    case "test":
      return `Test runner crashed with ${summarize(message)} — the project's own test setup is broken; a human should fix before further cycles can be judged.`;
    case "scout":
      return `Scout phase failed at runtime (${summarize(message)}) — likely a transient runtime/SDK issue; expect retry on next cycle.`;
    case "worker":
      return workerRuntimeErrorLearnings(message);
    case "diff-classifier":
      return `Diff classifier failed to parse the unified diff (${summarize(message)}) — likely a novel file-type; testFilePatterns or the parser needs an update.`;
    case "gatekeeper":
      return `Gatekeeper phase failed at runtime (${summarize(message)}) — likely a transient runtime/SDK issue; expect retry on next cycle.`;
  }
}

function workerRuntimeErrorLearnings(message: string): string {
  // Tool-rejection messages can ride in via runtime errors when a tool
  // failure cascades into a non-recoverable runtime exception. Surface
  // the more specific learnings sentence for that shape; fall back to a
  // generic worker-crash sentence otherwise.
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

function capitalize(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}
