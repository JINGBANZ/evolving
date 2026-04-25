import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles } from "../../../src/tool/list-files.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-listfiles-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("listFiles tool", () => {
  test("lists entries with file/dir annotations", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "a");
      writeFileSync(join(cwd, "b.txt"), "b");
      mkdirSync(join(cwd, "sub"));

      const r = await listFiles.execute({ path: "." }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("3 of 3 entries");
      expect(r.data).toContain("a.txt  (file)");
      expect(r.data).toContain("b.txt  (file)");
      expect(r.data).toContain("sub/  (dir)");
    });
  });

  test("head-limits and signals truncation", async () => {
    await withTempDir(async (cwd) => {
      for (let i = 0; i < 5; i++) writeFileSync(join(cwd, `f${i}.txt`), "");
      const r = await listFiles.execute({ path: ".", limit: 2 }, { cwd });
      expect(r.data).toContain("2 of 5 entries (truncated)");
      const lines = r.data.split("\n").filter((l) => l.endsWith("(file)"));
      expect(lines.length).toBe(2);
    });
  });

  test("rejects paths that escape cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await listFiles.execute({ path: "../" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the working directory");
    });
  });

  test("returns isError when directory does not exist", async () => {
    await withTempDir(async (cwd) => {
      const r = await listFiles.execute({ path: "nope" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });

  test("can list a subdirectory", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "sub", "x.txt"), "");
      const r = await listFiles.execute({ path: "sub" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("x.txt  (file)");
    });
  });

  test("default path is '.'", () => {
    const parsed = listFiles.inputSchema.parse({});
    expect(parsed.path).toBe(".");
  });

  test("broken symlink is annotated as 'other' rather than crashing the listing", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "real.txt"), "");
      symlinkSync(join(cwd, "does-not-exist"), join(cwd, "broken"));
      const r = await listFiles.execute({ path: "." }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("broken  (other)");
      expect(r.data).toContain("real.txt  (file)");
    });
  });
});
