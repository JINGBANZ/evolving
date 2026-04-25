import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "../../../src/tool/read-file.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-readfile-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("readFile tool", () => {
  test("returns full file with EOF marker when no offset/limit given", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "hello.txt"), "one\ntwo\nthree");
      const r = await readFile.execute({ path: "hello.txt" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("lines 1-3 of 3 (EOF)");
      expect(r.data).toContain("one\ntwo\nthree");
    });
  });

  test("paginates with offset and limit", async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n");
      writeFileSync(join(cwd, "big.txt"), lines);

      const r = await readFile.execute({ path: "big.txt", offset: 3, limit: 4 }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("lines 3-6 of 10");
      expect(r.data).not.toContain("(EOF)");
      expect(r.data).toContain("line3\nline4\nline5\nline6");
      expect(r.data).not.toContain("line7");
    });
  });

  test("trailing window includes EOF marker", async () => {
    await withTempDir(async (cwd) => {
      const lines = Array.from({ length: 5 }, (_, i) => `L${i + 1}`).join("\n");
      writeFileSync(join(cwd, "f.txt"), lines);
      const r = await readFile.execute({ path: "f.txt", offset: 4, limit: 10 }, { cwd });
      expect(r.data).toContain("lines 4-5 of 5 (EOF)");
    });
  });

  test("rejects paths that escape cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await readFile.execute({ path: "../etc/passwd" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the working directory");
    });
  });

  test("returns isError on missing file", async () => {
    await withTempDir(async (cwd) => {
      const r = await readFile.execute({ path: "nope.txt" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });

  test("input schema rejects offset < 1 and limit < 1", () => {
    expect(readFile.inputSchema.safeParse({ path: "x", offset: 0 }).success).toBe(false);
    expect(readFile.inputSchema.safeParse({ path: "x", limit: 0 }).success).toBe(false);
    expect(readFile.inputSchema.safeParse({ path: "x", offset: 1, limit: 1 }).success).toBe(true);
  });
});
