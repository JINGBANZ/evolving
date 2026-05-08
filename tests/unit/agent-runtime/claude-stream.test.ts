import { describe, expect, test } from "bun:test";
import {
  type ClaudeStreamEvent,
  extractFinalResult,
  parseClaudeStreamLine,
} from "../../../src/agent-runtime/adapters/claude-stream.js";

describe("parseClaudeStreamLine", () => {
  test("parses a system init event", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "abc-123",
      cwd: "/tmp/worktree",
    });
    expect(parseClaudeStreamLine(line)).toEqual({
      kind: "system-init",
      sessionId: "abc-123",
      cwd: "/tmp/worktree",
    });
  });

  test("returns null for malformed JSON", () => {
    expect(parseClaudeStreamLine("not json")).toBeNull();
  });

  test("parses a system sandbox-violation event", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "sandbox_violation",
      tool: "Bash",
      message: "blocked write to /etc/passwd",
    });
    expect(parseClaudeStreamLine(line)).toEqual({
      kind: "system-violation",
      tool: "Bash",
      message: "blocked write to /etc/passwd",
    });
  });

  test("parses assistant-text from an assistant content block", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "hello world" }] },
    });
    expect(parseClaudeStreamLine(line)).toEqual({
      kind: "assistant-text",
      text: "hello world",
    });
  });

  test("parses a result event with token usage", () => {
    const line = JSON.stringify({
      type: "result",
      subtype: "success",
      result: "final output text",
      usage: {
        input_tokens: 100,
        output_tokens: 200,
        cache_creation_input_tokens: 50,
        cache_read_input_tokens: 25,
      },
    });
    expect(parseClaudeStreamLine(line)).toEqual({
      kind: "result",
      output: "final output text",
      tokensUsed: 375,
      subtype: "success",
    });
  });

  test("returns null for unknown event types", () => {
    expect(parseClaudeStreamLine(JSON.stringify({ type: "unknown" }))).toBeNull();
  });
});

describe("extractFinalResult", () => {
  test("extracts output, tokensUsed, and violations from an event sequence", () => {
    const events: ClaudeStreamEvent[] = [
      { kind: "system-init", sessionId: "x", cwd: "/tmp" },
      { kind: "system-violation", tool: "Bash", message: "denied" },
      { kind: "assistant-text", text: "thinking..." },
      { kind: "result", output: "final answer", tokensUsed: 500, subtype: "success" },
    ];
    expect(extractFinalResult(events)).toEqual({
      output: "final answer",
      tokensUsed: 500,
      sandboxViolations: [{ tool: "Bash", message: "denied" }],
      subtype: "success",
    });
  });

  test("returns subtype 'missing' when no result event appears", () => {
    const events: ClaudeStreamEvent[] = [
      { kind: "assistant-text", text: "started but never finished" },
    ];
    expect(extractFinalResult(events)).toEqual({
      output: "",
      tokensUsed: 0,
      sandboxViolations: [],
      subtype: "missing",
    });
  });
});
