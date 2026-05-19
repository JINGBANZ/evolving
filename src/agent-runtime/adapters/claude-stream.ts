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
 * (tool results), and `result` (final aggregate with token usage). One
 * `assistant` message can carry multiple content blocks (e.g. text +
 * tool_use), so `parseClaudeStreamLine` returns an array — one event per
 * recognized block. Unrecognized lines return an empty array; the
 * adapter still uses the raw line as a stall-detector heartbeat.
 */

export type ClaudeStreamEvent =
  | { kind: "system-init"; sessionId: string; cwd: string }
  | { kind: "system-violation"; tool: string; message: string }
  | { kind: "assistant-text"; text: string }
  | { kind: "tool-use"; tool: string; input: Record<string, unknown> }
  | { kind: "result"; output: string; tokensUsed: number; subtype: "success" | "error" };

export function parseClaudeStreamLine(line: string): readonly ClaudeStreamEvent[] {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isRecord(raw)) return [];
  if (raw.type === "system" && raw.subtype === "init") {
    if (typeof raw.session_id !== "string" || typeof raw.cwd !== "string") return [];
    return [{ kind: "system-init", sessionId: raw.session_id, cwd: raw.cwd }];
  }
  if (raw.type === "system" && raw.subtype === "sandbox_violation") {
    if (typeof raw.tool !== "string" || typeof raw.message !== "string") return [];
    return [{ kind: "system-violation", tool: raw.tool, message: raw.message }];
  }
  if (raw.type === "assistant" && isRecord(raw.message)) {
    const content = raw.message.content;
    if (!Array.isArray(content)) return [];
    const events: ClaudeStreamEvent[] = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        events.push({ kind: "assistant-text", text: block.text });
        continue;
      }
      if (block.type === "tool_use" && typeof block.name === "string") {
        const input = isRecord(block.input) ? block.input : {};
        events.push({ kind: "tool-use", tool: block.name, input });
      }
    }
    return events;
  }
  if (raw.type === "result") {
    if (raw.subtype !== "success" && raw.subtype !== "error") return [];
    if (!isRecord(raw.usage)) return [];
    const u = raw.usage;
    const tokens =
      numberOr(u.input_tokens, 0) +
      numberOr(u.output_tokens, 0) +
      numberOr(u.cache_creation_input_tokens, 0) +
      numberOr(u.cache_read_input_tokens, 0);
    const output = typeof raw.result === "string" ? raw.result : "";
    return [{ kind: "result", output, tokensUsed: tokens, subtype: raw.subtype }];
  }
  return [];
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
