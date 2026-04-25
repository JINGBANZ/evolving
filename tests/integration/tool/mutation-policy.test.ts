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

const policy = {
  protectedPaths: ["src/auth/", "database/migrations"],
  allowedFileExtensions: [".ts", ".json"],
};

const policyNoExt = {
  protectedPaths: ["src/auth/"],
  allowedFileExtensions: null,
};

describe("checkMutationPath", () => {
  test("accepts a valid path with allowed extension", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("src/foo.ts", cwd, policy);
      expect(r.ok).toBe(true);
    });
  });

  test("rejects path outside cwd", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("../escape.ts", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("outside the working directory");
    });
  });

  test("rejects .git/ layer-1 even if not in protectedPaths", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(join(cwd, ".git"));
      const r = await checkMutationPath(".git/config", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("layer-1 framework-disallowed");
    });
  });

  test("rejects nested .git/ paths", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath(".git/objects/abc", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("layer-1");
    });
  });

  test("rejects a .git segment at any depth (vendored repo)", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("src/vendor/foo/.git/HEAD", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(".git segment");
    });
  });

  test("does not reject paths that merely contain '.git' as a substring", async () => {
    await withTempDir(async (cwd) => {
      // `.gitignore` is a single segment with `.git` as substring, not as a segment itself.
      const r = await checkMutationPath(".gitignore", cwd, {
        protectedPaths: [],
        allowedFileExtensions: [""],
      });
      expect(r.ok).toBe(true);
    });
  });

  test("rejects protectedPaths with prefix match", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("src/auth/login.ts", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("protected path");
    });
  });

  test("rejects protectedPaths whether or not the prefix has a trailing slash", async () => {
    await withTempDir(async (cwd) => {
      // 'database/migrations' is configured without trailing slash
      const r = await checkMutationPath("database/migrations/001.sql", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("protected path");
    });
  });

  test("does not match a protected prefix on a differently-named sibling", async () => {
    await withTempDir(async (cwd) => {
      // 'src/authority.ts' must NOT be matched by 'src/auth/' — exact dir boundary
      const r = await checkMutationPath("src/authority.ts", cwd, policy);
      expect(r.ok).toBe(true);
    });
  });

  test("rejects disallowed extensions when allowlist is set", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("foo.sh", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("not in allowedFileExtensions");
    });
  });

  test("rejects no-extension files when '' is not in allowlist", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("Makefile", cwd, policy);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain("(none)");
    });
  });

  test("skips the extension check when allowedFileExtensions is null", async () => {
    await withTempDir(async (cwd) => {
      const r = await checkMutationPath("foo.sh", cwd, policyNoExt);
      expect(r.ok).toBe(true);
    });
  });

  test("symlink that escapes cwd is caught by the scope check", async () => {
    await withTempDir(async (cwd) => {
      const outside = mkdtempSync(join(tmpdir(), "evolving-mut-outside-"));
      try {
        writeFileSync(join(outside, "secret.ts"), "");
        symlinkSync(join(outside, "secret.ts"), join(cwd, "alias.ts"));
        const r = await checkMutationPath("alias.ts", cwd, policy);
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
    const r = await checkMutationPath("foo.ts", ghostCwd, policy);
    expect(r.ok).toBe(true);
  });
});
