import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWriteFile } from "../../../src/tool/write-file.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-writefile-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

const policy = {
  protectedPaths: ["src/auth/"],
  allowedFileExtensions: [".ts", ".json"],
};

describe("writeFile tool (factory)", () => {
  test("writes content to a new file", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "out.ts", content: "hello" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("wrote 5 bytes");
      expect(readFileSync(join(cwd, "out.ts"), "utf8")).toBe("hello");
    });
  });

  test("creates parent directories as needed", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "deep/nested/path/file.ts", content: "x" }, { cwd });
      expect(r.isError).toBe(false);
      expect(readFileSync(join(cwd, "deep/nested/path/file.ts"), "utf8")).toBe("x");
    });
  });

  test("overwrites an existing file", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "exists.ts"), "old");
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "exists.ts", content: "new" }, { cwd });
      expect(r.isError).toBe(false);
      expect(readFileSync(join(cwd, "exists.ts"), "utf8")).toBe("new");
    });
  });

  test("rejects writes to .git/", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".git"));
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: ".git/HEAD", content: "x" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("layer-1");
    });
  });

  test("rejects writes to a protected path", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "src/auth/login.ts", content: "x" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("protected");
    });
  });

  test("rejects writes to a disallowed extension", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "secret.env", content: "x" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("not in allowedFileExtensions");
    });
  });

  test("rejects writes outside cwd", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "../escape.ts", content: "x" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("outside the working directory");
    });
  });

  test("byte count counts UTF-8 bytes, not code units", async () => {
    await withTempDir(async (cwd) => {
      const tool = createWriteFile(policy);
      // "héllo" is 6 UTF-8 bytes (é is 2 bytes), 5 code units.
      const r = await tool.execute({ path: "f.ts", content: "héllo" }, { cwd });
      expect(r.data).toContain("wrote 6 bytes");
    });
  });

  test("surfaces fs errors as isError", async () => {
    await withTempDir(async (cwd) => {
      // Try to write to a path where a parent is a regular file (not a dir).
      writeFileSync(join(cwd, "blocker.ts"), "");
      const tool = createWriteFile(policy);
      const r = await tool.execute({ path: "blocker.ts/child.ts", content: "x" }, { cwd });
      expect(r.isError).toBe(true);
    });
  });
});
