import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScopedReadFile } from "../../../src/tool/scoped-read-file.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-scopedread-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("createScopedReadFile (factory)", () => {
  test("reads a file inside the allowed glob set", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".evolving/prompts"), { recursive: true });
      writeFileSync(join(cwd, ".evolving/prompts/scout.md"), "scout prompt");
      const tool = createScopedReadFile({ allowedGlobs: [".evolving/prompts/*.md"] });
      const r = await tool.execute({ path: ".evolving/prompts/scout.md" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("scout prompt");
    });
  });

  test("rejects a file outside the glob set", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "secret.ts"), "x");
      const tool = createScopedReadFile({ allowedGlobs: [".evolving/prompts/*.md"] });
      const r = await tool.execute({ path: "secret.ts" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the allowed glob set");
    });
  });

  test("rejects a different prompt file in a non-allowed location", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, "elsewhere"), { recursive: true });
      writeFileSync(join(cwd, "elsewhere/scout.md"), "x");
      const tool = createScopedReadFile({ allowedGlobs: [".evolving/prompts/*.md"] });
      const r = await tool.execute({ path: "elsewhere/scout.md" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });

  test("supports multiple globs (default + tagged)", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".evolving/perf/prompts"), { recursive: true });
      writeFileSync(join(cwd, ".evolving/perf/prompts/scout.md"), "tagged");
      const tool = createScopedReadFile({
        allowedGlobs: [".evolving/prompts/*.md", ".evolving/*/prompts/*.md"],
      });
      const r = await tool.execute({ path: ".evolving/perf/prompts/scout.md" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("tagged");
    });
  });

  test("paginates like the unscoped readFile", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".evolving/prompts"), { recursive: true });
      const lines = Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join("\n");
      writeFileSync(join(cwd, ".evolving/prompts/big.md"), lines);
      const tool = createScopedReadFile({ allowedGlobs: [".evolving/prompts/*.md"] });
      const r = await tool.execute(
        { path: ".evolving/prompts/big.md", offset: 3, limit: 4 },
        { cwd },
      );
      expect(r.data).toContain("lines 3-6 of 10");
      expect(r.data).toContain("L3\nL4\nL5\nL6");
    });
  });

  test("isError when the file is missing despite being in-glob", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".evolving/prompts"), { recursive: true });
      const tool = createScopedReadFile({ allowedGlobs: [".evolving/prompts/*.md"] });
      const r = await tool.execute({ path: ".evolving/prompts/missing.md" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });
});
