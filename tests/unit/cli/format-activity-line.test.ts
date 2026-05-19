import { describe, expect, test } from "bun:test";
import { formatActivityLine } from "../../../src/cli/run.js";

describe("formatActivityLine", () => {
  test("formats Bash with its command first line", () => {
    expect(
      formatActivityLine({ kind: "tool-use", tool: "Bash", input: { command: "bun run gate" } }),
    ).toBe("· Bash: bun run gate");
  });

  test("trims a multiline Bash command to the first line", () => {
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "Bash",
        input: { command: "ls -la\necho hi" },
      }),
    ).toBe("· Bash: ls -la");
  });

  test("formats file-tool calls with file_path", () => {
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "Edit",
        input: { file_path: "/repo/src/foo.ts", old_string: "x", new_string: "y" },
      }),
    ).toBe("· Edit: /repo/src/foo.ts");
  });

  test("formats Read with file_path", () => {
    expect(
      formatActivityLine({ kind: "tool-use", tool: "Read", input: { file_path: "/repo/a.ts" } }),
    ).toBe("· Read: /repo/a.ts");
  });

  test("formats Grep with pattern", () => {
    expect(formatActivityLine({ kind: "tool-use", tool: "Grep", input: { pattern: "TODO" } })).toBe(
      "· Grep: TODO",
    );
  });

  test("formats an unknown tool by stringifying its input", () => {
    expect(formatActivityLine({ kind: "tool-use", tool: "Frobnicate", input: { x: 1 } })).toBe(
      '· Frobnicate: {"x":1}',
    );
  });

  test("falls back to the tool name when the unknown tool has empty input", () => {
    expect(formatActivityLine({ kind: "tool-use", tool: "DoThing", input: {} })).toBe("· DoThing");
  });

  test("formats assistant-text with its first line", () => {
    expect(
      formatActivityLine({
        kind: "assistant-text",
        text: "I will start by reading the file.\nThen I'll edit it.",
      }),
    ).toBe("· I will start by reading the file.");
  });

  test("returns empty string for whitespace-only assistant-text", () => {
    expect(formatActivityLine({ kind: "assistant-text", text: "   \n  " })).toBe("");
  });

  test("truncates lines longer than the cap with an ellipsis", () => {
    const long = "x".repeat(200);
    const line = formatActivityLine({
      kind: "tool-use",
      tool: "Bash",
      input: { command: long },
    });
    // "· Bash: " prefix + truncated tail. The cap applies to the *detail*, not
    // the full line, but the result must still end with the ellipsis sentinel.
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBeLessThan(long.length);
  });
});
