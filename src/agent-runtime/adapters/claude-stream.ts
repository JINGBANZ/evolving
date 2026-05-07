/**
 * Parser for Claude Code CLI's `--output-format=stream-json` envelope.
 * Pure functions — no I/O, no side effects. The adapter
 * (`claude-cli.ts`) feeds raw stdout lines through `parseClaudeStreamLine`
 * one at a time, then calls `extractFinalResult` on the accumulated
 * events to produce the adapter's final output. Both exports are pure
 * stream-shaping helpers.
 *
 * Event taxonomy reference: Claude Code stream-json output includes
 * `system` (init/violation), `assistant` (text + tool calls), `user`
 * (tool results), and `result` (final aggregate with token usage).
 * Malformed lines are tolerated — the parser returns `null` and the
 * adapter logs/skips the line.
 */

export type ClaudeStreamEvent =
  | { kind: "system-init"; sessionId: string; cwd: string }
  | { kind: "system-violation"; tool: string; message: string }
  | { kind: "assistant-text"; text: string }
  | { kind: "result"; output: string; tokensUsed: number; subtype: "success" | "error" };

export function parseClaudeStreamLine(line: string): ClaudeStreamEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.type === "system" && raw.subtype === "init") {
    if (typeof raw.session_id !== "string" || typeof raw.cwd !== "string") return null;
    return { kind: "system-init", sessionId: raw.session_id, cwd: raw.cwd };
  }
  if (raw.type === "system" && raw.subtype === "sandbox_violation") {
    if (typeof raw.tool !== "string" || typeof raw.message !== "string") return null;
    return { kind: "system-violation", tool: raw.tool, message: raw.message };
  }
  if (raw.type === "assistant" && isRecord(raw.message)) {
    const content = raw.message.content;
    if (!Array.isArray(content)) return null;
    const textBlock = content.find(
      (b): b is { type: "text"; text: string } =>
        isRecord(b) && b.type === "text" && typeof b.text === "string",
    );
    if (!textBlock) return null;
    return { kind: "assistant-text", text: textBlock.text };
  }
  if (raw.type === "result") {
    if (raw.subtype !== "success" && raw.subtype !== "error") return null;
    if (!isRecord(raw.usage)) return null;
    const u = raw.usage;
    const tokens =
      numberOr(u.input_tokens, 0) +
      numberOr(u.output_tokens, 0) +
      numberOr(u.cache_creation_input_tokens, 0) +
      numberOr(u.cache_read_input_tokens, 0);
    const output = typeof raw.result === "string" ? raw.result : "";
    return { kind: "result", output, tokensUsed: tokens, subtype: raw.subtype };
  }
  return null;
}

export interface FinalResult {
  output: string;
  tokensUsed: number;
  sandboxViolations: ReadonlyArray<{ tool: string; message: string }>;
  subtype: "success" | "error" | "missing";
}

export function extractFinalResult(events: readonly ClaudeStreamEvent[]): FinalResult {
  const violations: { tool: string; message: string }[] = [];
  for (const e of events) {
    if (e.kind === "system-violation") {
      violations.push({ tool: e.tool, message: e.message });
    }
  }
  let result: Extract<ClaudeStreamEvent, { kind: "result" }> | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.kind === "result") {
      result = e;
      break;
    }
  }
  if (!result) {
    return { output: "", tokensUsed: 0, sandboxViolations: violations, subtype: "missing" };
  }
  return {
    output: result.output,
    tokensUsed: result.tokensUsed,
    sandboxViolations: violations,
    subtype: result.subtype,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === "number" ? v : fallback;
}
