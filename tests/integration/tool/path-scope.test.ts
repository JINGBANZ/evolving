import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInsideCwd } from "../../../src/tool/path-scope.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-pathscope-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("resolveInsideCwd", () => {
  test("accepts a path inside cwd and returns absolute", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "a.txt"), "");
      const r = await resolveInsideCwd("a.txt", cwd);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.absolute).toBe(await realpath(join(cwd, "a.txt")));
    });
  });

  test("rejects '..' traversal lexically", async () => {
    await withTempDir(async (cwd) => {
      const r = await resolveInsideCwd("../etc/passwd", cwd);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("outside the working directory");
    });
  });

  test("rejects in-repo symlink that points outside cwd", async () => {
    await withTempDir(async (cwd) => {
      // Create a separate dir outside cwd, then a symlink inside cwd pointing at it.
      const outsideRoot = mkdtempSync(join(tmpdir(), "evolving-outside-"));
      try {
        const target = join(outsideRoot, "secret.txt");
        writeFileSync(target, "shh");
        symlinkSync(target, join(cwd, "escape"));

        const r = await resolveInsideCwd("escape", cwd);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error).toContain("outside the working directory");
      } finally {
        rmSync(outsideRoot, { recursive: true, force: true });
      }
    });
  });

  test("accepts in-repo symlink that points back inside cwd", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "real.txt"), "ok");
      symlinkSync(join(cwd, "real.txt"), join(cwd, "alias"));
      const r = await resolveInsideCwd("alias", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("non-existent path passes if lexically inside cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await resolveInsideCwd("does/not/exist.txt", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("trailing slash on cwd is normalized", async () => {
    await withTempDir(async (cwd) => {
      writeFileSync(join(cwd, "x.txt"), "");
      const r = await resolveInsideCwd("x.txt", `${cwd}/`);
      expect(r.ok).toBe(true);
    });
  });

  test("subdirectory inside cwd is accepted", async () => {
    await withTempDir(async (cwd) => {
      await mkdir(join(cwd, "nested"));
      const r = await resolveInsideCwd("nested", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("the cwd itself is accepted", async () => {
    await withTempDir(async (cwd) => {
      const r = await resolveInsideCwd(".", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("symlinked cwd is normalized — both sides realpath'd", async () => {
    await withTempDir(async (realCwd) => {
      mkdirSync(join(realCwd, "real"));
      writeFileSync(join(realCwd, "real", "f.txt"), "");
      symlinkSync(join(realCwd, "real"), join(realCwd, "alias"));
      const r = await resolveInsideCwd("f.txt", join(realCwd, "alias"));
      expect(r.ok).toBe(true);
    });
  });

  test("non-existent cwd falls back to lexical resolution", async () => {
    // realpath(cwd) fails (ENOENT) — the resolver should not crash; it
    // falls back to the lexical cwd and accepts paths inside it.
    const ghostCwd = join(tmpdir(), `evolving-pathscope-ghost-${Date.now()}`);
    const r = await resolveInsideCwd("inside.txt", ghostCwd);
    expect(r.ok).toBe(true);
  });
});
