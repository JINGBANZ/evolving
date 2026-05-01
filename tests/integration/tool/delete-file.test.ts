import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeleteFile } from "../../../src/tool/delete-file.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-delfile-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("deleteFile tool (factory)", () => {
  test("deletes an existing file", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "victim.ts"), "");
      const tool = createDeleteFile();
      const r = await tool.execute({ path: "victim.ts" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("deleted victim.ts");
      expect(existsSync(join(cwd, "victim.ts"))).toBe(false);
    });
  });

  test("rejects deletes to .git/", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".git"));
      writeFileSync(join(cwd, ".git", "HEAD"), "");
      const tool = createDeleteFile();
      const r = await tool.execute({ path: ".git/HEAD" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("layer-1");
      expect(existsSync(join(cwd, ".git/HEAD"))).toBe(true);
    });
  });

  test("rejects deletes outside cwd", async () => {
    await withTempDir(async (cwd) => {
      const tool = createDeleteFile();
      const r = await tool.execute({ path: "../escape.ts" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the working directory");
    });
  });

  test("isError true on missing file", async () => {
    await withTempDir(async (cwd) => {
      const tool = createDeleteFile();
      const r = await tool.execute({ path: "nope.ts" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });

  test("refuses directories (unlink errors)", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, "adir"));
      const tool = createDeleteFile();
      const r = await tool.execute({ path: "adir" }, { cwd });
      expect(r.isError).toBe(true);
      expect(existsSync(join(cwd, "adir"))).toBe(true);
    });
  });
});
