import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchFiles } from "../../../src/tool/search-files.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-search-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("searchFiles tool", () => {
  test("finds matches and reports count", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.ts"), "function foo() {}\n");
      writeFileSync(join(cwd, "b.ts"), "const bar = foo;\n");
      const r = await searchFiles.execute({ pattern: "foo" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("2 matches");
      expect(r.data).toContain("a.ts");
      expect(r.data).toContain("b.ts");
    });
  });

  test("reports zero matches without error", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.ts"), "hello\n");
      const r = await searchFiles.execute({ pattern: "nothing-here" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("0 matches");
    });
  });

  test("head-limits and signals truncation", async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 10 }, (_, i) => `match-${i}`).join("\n");
      writeFileSync(join(cwd, "big.txt"), lines);
      const r = await searchFiles.execute({ pattern: "match-", limit: 3 }, { cwd });
      expect(r.data).toContain("(truncated at 3");
      // exactly 3 result lines following the header
      const resultLines = r.data
        .split("\n")
        .slice(1)
        .filter((l) => l.length > 0);
      expect(resultLines.length).toBe(3);
    });
  });

  test("scopes search to a subdirectory", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "sub", "a.txt"), "hello\n");
      writeFileSync(join(cwd, "outside.txt"), "hello\n");
      const r = await searchFiles.execute({ pattern: "hello", path: "sub" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("1 match");
      expect(r.data).toContain("a.txt");
      expect(r.data).not.toContain("outside.txt");
    });
  });

  test("respects glob filter", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.ts"), "needle\n");
      writeFileSync(join(cwd, "b.md"), "needle\n");
      const r = await searchFiles.execute({ pattern: "needle", glob: "*.ts" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("1 match");
      expect(r.data).toContain("a.ts");
      expect(r.data).not.toContain("b.md");
    });
  });

  test("rejects path that escapes cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await searchFiles.execute({ pattern: "x", path: "../" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the working directory");
    });
  });

  test("caseInsensitive flag works", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "HELLO\n");
      const sensitive = await searchFiles.execute({ pattern: "hello" }, { cwd });
      expect(sensitive.data).toContain("0 matches");
      const insensitive = await searchFiles.execute(
        { pattern: "hello", caseInsensitive: true },
        { cwd },
      );
      expect(insensitive.data).toContain("1 match");
    });
  });

  test("returns isError when rg fails on a malformed pattern", async () => {
    await withTempDir(async (cwd) => {
      // `(?` is an unclosed group — ripgrep returns a regex-compile error.
      const r = await searchFiles.execute({ pattern: "(?" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("rg exited");
    });
  });

  test("input schema rejects empty pattern and non-positive limit", () => {
    expect(searchFiles.inputSchema.safeParse({ pattern: "" }).success).toBe(false);
    expect(searchFiles.inputSchema.safeParse({ pattern: "x", limit: 0 }).success).toBe(false);
    expect(searchFiles.inputSchema.safeParse({ pattern: "x" }).success).toBe(true);
  });

  test("returns a clear message when ripgrep is not on PATH", async () => {
    // PATH is process-global — relies on bun's serial-by-default test
    // execution within a file. If anyone adds `test.concurrent` here,
    // this test becomes a landmine for whichever sibling test spawns rg.
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "hello\n");
      const original = process.env.PATH;
      process.env.PATH = "/nonexistent-evolving-path-isolation";
      try {
        const r = await searchFiles.execute({ pattern: "hello" }, { cwd });
        expect(r.isError).toBe(true);
        expect(r.data).toContain("ripgrep ('rg') is not on PATH");
      } finally {
        process.env.PATH = original;
      }
    });
  });
});
