import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMutationPath } from "../../../src/tool/mutation-policy.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-mutpolicy-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("checkMutationPath", () => {
  test("accepts a valid in-cwd path", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("src/foo.ts", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("rejects path outside cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("../escape.ts", cwd);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("outside the working directory");
    });
  });

  test("rejects .git/ layer-1", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".git"));
      const r = await checkMutationPath(".git/config", cwd);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("layer-1 framework-disallowed");
    });
  });

  test("rejects nested .git/ paths", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath(".git/objects/abc", cwd);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("layer-1");
    });
  });

  test("rejects a .git segment at any depth (vendored repo)", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("src/vendor/foo/.git/HEAD", cwd);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(".git segment");
    });
  });

  test("does not reject paths that merely contain '.git' as a substring", async () => {
    await withTempDir(async (cwd) => {
      // `.gitignore` is a single segment with `.git` as substring, not as a segment itself.
      const r = await checkMutationPath(".gitignore", cwd);
      expect(r.ok).toBe(true);
    });
  });

  test("symlink that escapes cwd is caught by the scope check", async () => {
    await withTempDir(async (cwd) => {
      const outside = mkdtempSync(join(tmpdir(), "evolving-mut-outside-"));
      try {
        writeFileSync(join(outside, "secret.ts"), "");
        symlinkSync(join(outside, "secret.ts"), join(cwd, "alias.ts"));
        const r = await checkMutationPath("alias.ts", cwd);
        expect(r.ok).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  test("non-existent cwd falls back to lexical resolution and still validates", async () => {
    // realpath(cwd) fails (ENOENT) — the policy gate should fall back to
    // the lexical cwd rather than crash, and continue applying its checks.
    const ghostCwd = join(tmpdir(), `evolving-mut-ghost-${Date.now()}`);
    const r = await checkMutationPath("foo.ts", ghostCwd);
    expect(r.ok).toBe(true);
  });
});
