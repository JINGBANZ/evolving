/**
 * Parser for Claude Code CLI's `--output-format=stream-json` envelope.
 * Pure functions — no I/O, no side effects. The adapter
 * (`claude-cli.ts`) feeds raw stdout lines through `parseClaudeStreamLine`
 * one at a time; events are accumulated into a final result by a separate
 * aggregator (added in a subsequent task).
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
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
