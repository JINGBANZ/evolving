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
    expect(parseClaudeStreamLine(line)).toEqual([
      { kind: "system-init", sessionId: "abc-123", cwd: "/tmp/worktree" },
    ]);
  });

  test("returns an empty array for malformed JSON", () => {
    expect(parseClaudeStreamLine("not json")).toEqual([]);
  });

  test("parses a system sandbox-violation event", () => {
    const line = JSON.stringify({
      type: "system",
      subtype: "sandbox_violation",
      tool: "Bash",
      message: "blocked write to /etc/passwd",
    });
    expect(parseClaudeStreamLine(line)).toEqual([
      { kind: "system-violation", tool: "Bash", message: "blocked write to /etc/passwd" },
    ]);
  });

  test("parses assistant-text from an assistant content block", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "hello world" }] },
    });
    expect(parseClaudeStreamLine(line)).toEqual([{ kind: "assistant-text", text: "hello world" }]);
  });

  test("parses an assistant tool_use content block", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Bash",
            input: { command: "bun run gate", description: "Run gate" },
          },
        ],
      },
    });
    expect(parseClaudeStreamLine(line)).toEqual([
      {
        kind: "tool-use",
        tool: "Bash",
        input: { command: "bun run gate", description: "Run gate" },
      },
    ]);
  });

  test("emits one event per content block when an assistant message mixes text and tool_use", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "I'll run the gate." },
          { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "bun run gate" } },
        ],
      },
    });
    expect(parseClaudeStreamLine(line)).toEqual([
      { kind: "assistant-text", text: "I'll run the gate." },
      { kind: "tool-use", tool: "Bash", input: { command: "bun run gate" } },
    ]);
  });

  test("ignores user messages carrying tool_result (kept off the activity stream)", () => {
    // tool_result events are dropped from the structured event list — they're
    // noisy and the user only needs to see what's being *started*, not echoed
    // back. Stall detection still treats the raw line as proof of life
    // (claude-code.ts), so the parser doesn't need to surface them.
    const line = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
      },
    });
    expect(parseClaudeStreamLine(line)).toEqual([]);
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
    expect(parseClaudeStreamLine(line)).toEqual([
      { kind: "result", output: "final output text", tokensUsed: 375, subtype: "success" },
    ]);
  });

  test("returns an empty array for unknown event types", () => {
    expect(parseClaudeStreamLine(JSON.stringify({ type: "unknown" }))).toEqual([]);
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
