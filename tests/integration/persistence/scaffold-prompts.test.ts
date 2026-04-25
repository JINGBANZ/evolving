import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scaffoldPrompts } from "../../../src/persistence/scaffold-prompts.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-scaffold-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("scaffoldPrompts", () => {
  test("creates the prompts dir and writes all four files on a fresh run", async () => {
    await withTempDir(async (dir) => {
      const promptsDir = join(dir, ".evolving", "prompts");
      const result = await scaffoldPrompts(promptsDir);

      expect(result.written.sort()).toEqual([
        "gatekeeper.md",
        "retrospector.md",
        "scout.md",
        "worker.md",
      ]);
      expect(result.kept).toEqual([]);

      for (const name of result.written) {
        expect(existsSync(join(promptsDir, name))).toBe(true);
      }
    });
  });

  test("preserves existing files (humans evolve prompts; init must not blow them away)", async () => {
    await withTempDir(async (dir) => {
      const promptsDir = join(dir, ".evolving", "prompts");
      await mkdir(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "scout.md"), "user-edited scout");

      const result = await scaffoldPrompts(promptsDir);
      expect(result.kept).toContain("scout.md");
      expect(result.written.sort()).toEqual(["gatekeeper.md", "retrospector.md", "worker.md"]);

      // The pre-existing file is untouched.
      expect(readFileSync(join(promptsDir, "scout.md"), "utf8")).toBe("user-edited scout");
    });
  });

  test("idempotent: a second call writes nothing new and keeps everything", async () => {
    await withTempDir(async (dir) => {
      const promptsDir = join(dir, ".evolving", "prompts");
      await scaffoldPrompts(promptsDir);

      const second = await scaffoldPrompts(promptsDir);
      expect(second.written).toEqual([]);
      expect(second.kept.sort()).toEqual([
        "gatekeeper.md",
        "retrospector.md",
        "scout.md",
        "worker.md",
      ]);
    });
  });

  test("works with a tagged prompts directory under .evolving/<tag>/", async () => {
    await withTempDir(async (dir) => {
      const promptsDir = join(dir, ".evolving", "perf", "prompts");
      const result = await scaffoldPrompts(promptsDir);
      expect(result.written.length).toBe(4);
      expect(existsSync(join(promptsDir, "scout.md"))).toBe(true);
    });
  });
});
