import { describe, expect, test } from "bun:test";
import { parseClaudeStreamLine } from "../../../src/agent-runtime/adapters/claude-stream.js";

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
});
