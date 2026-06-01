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

  test("formats an unknown tool by probing the priority key list", () => {
    // MCP-style tool name + a recognized primary key in its input.
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "mcp__notion__search",
        input: { query: "design docs", filter: { page_size: 5 } },
      }),
    ).toBe("· mcp__notion__search: design docs");
  });

  test("falls back to the first non-empty string value when no priority key matches", () => {
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "Frobnicate",
        input: { strength: 5, label: "spin-up" },
      }),
    ).toBe("· Frobnicate: spin-up");
  });

  test("falls back to JSON-stringification when input has no string fields", () => {
    expect(formatActivityLine({ kind: "tool-use", tool: "Counter", input: { count: 7 } })).toBe(
      '· Counter: {"count":7}',
    );
  });

  test("falls back to the tool name when the unknown tool has empty input", () => {
    expect(formatActivityLine({ kind: "tool-use", tool: "DoThing", input: {} })).toBe("· DoThing");
  });

  test("prefers earlier priority keys over later ones (command beats description)", () => {
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "Bash",
        input: { command: "bun test", description: "run tests" },
      }),
    ).toBe("· Bash: bun test");
  });

  test("relativizes a file_path under the given working dir", () => {
    expect(
      formatActivityLine(
        {
          kind: "tool-use",
          tool: "Edit",
          input: { file_path: "/repo/.evolving/worktrees/8ac5efd1/src/orchestrator/run-cycle.ts" },
        },
        "/repo/.evolving/worktrees/8ac5efd1",
      ),
    ).toBe("· Edit: src/orchestrator/run-cycle.ts");
  });

  test("tolerates a working dir with a trailing slash", () => {
    expect(
      formatActivityLine(
        { kind: "tool-use", tool: "Read", input: { file_path: "/wt/a/b.ts" } },
        "/wt/",
      ),
    ).toBe("· Read: a/b.ts");
  });

  test("leaves a path outside the working dir untouched", () => {
    // A file edited outside the worktree stays absolute rather than turning
    // into `../../..` noise — the prefix-strip degrades gracefully.
    expect(
      formatActivityLine(
        { kind: "tool-use", tool: "Read", input: { file_path: "/elsewhere/a.ts" } },
        "/wt",
      ),
    ).toBe("· Read: /elsewhere/a.ts");
  });

  test("does not relativize a non-path detail (Bash command) under the working dir", () => {
    // A `command` is not a path-typed key, so even a command that begins with
    // the worktree path is left verbatim — stripping it would disguise a shell
    // invocation as a relative file path.
    expect(
      formatActivityLine(
        { kind: "tool-use", tool: "Bash", input: { command: "/wt/scripts/setup.sh --clean" } },
        "/wt",
      ),
    ).toBe("· Bash: /wt/scripts/setup.sh --clean");
  });

  test("relativizes the `path` key (Glob/Grep) as well as file_path", () => {
    expect(
      formatActivityLine({ kind: "tool-use", tool: "Glob", input: { path: "/wt/src/cli" } }, "/wt"),
    ).toBe("· Glob: src/cli");
  });

  test("does not relativize assistant-text even when a working dir is given", () => {
    expect(
      formatActivityLine({ kind: "assistant-text", text: "/wt/src/foo.ts is next" }, "/wt"),
    ).toBe("· /wt/src/foo.ts is next");
  });

  test("leaves the detail untouched when no working dir is given", () => {
    expect(
      formatActivityLine({
        kind: "tool-use",
        tool: "Edit",
        input: { file_path: "/repo/src/foo.ts" },
      }),
    ).toBe("· Edit: /repo/src/foo.ts");
  });

  test("does not strip a bare working-dir match that is not a path prefix", () => {
    // The working dir itself, with no trailing separator + child, isn't a
    // sub-path — leave it alone rather than collapsing it to an empty detail.
    expect(
      formatActivityLine({ kind: "tool-use", tool: "Read", input: { file_path: "/wt" } }, "/wt"),
    ).toBe("· Read: /wt");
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
