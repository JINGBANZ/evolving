import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertInsideTmpdir,
  composeGitCeiling,
  sanitizedGitEnv,
} from "../../helpers/temp-git-repo.js";

describe("assertInsideTmpdir", () => {
  test("accepts a path inside os.tmpdir()", () => {
    expect(() => assertInsideTmpdir(join(tmpdir(), "some-test-dir"))).not.toThrow();
  });

  test("accepts the tmpdir root itself", () => {
    expect(() => assertInsideTmpdir(tmpdir())).not.toThrow();
  });

  test("rejects a path outside the tmpdir", () => {
    // A repo-like path outside tmpdir — exactly the case the guard exists to catch.
    expect(() => assertInsideTmpdir("/Users/example/some-repo")).toThrow(
      /refusing to run test git operations outside/,
    );
  });

  test("rejects a sibling directory whose name shares the tmpdir prefix", () => {
    // e.g. if tmpdir is `/tmp` and someone passes `/tmpfoo/bar` — the naive
    // `startsWith(tmp)` check would accept it. The implementation appends `/`
    // to the prefix, so this must reject.
    const sibling = `${tmpdir()}foo/bar`;
    expect(() => assertInsideTmpdir(sibling)).toThrow();
  });

  test("rejects a relative path that resolves outside the tmpdir", () => {
    expect(() => assertInsideTmpdir(".")).toThrow();
  });
});

describe("sanitizedGitEnv", () => {
  test("strips GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_PREFIX, GIT_COMMON_DIR", () => {
    const original = process.env;
    const stubbed = {
      ...original,
      GIT_DIR: "/some/.git",
      GIT_WORK_TREE: "/some/work",
      GIT_INDEX_FILE: "/some/.git/index",
      GIT_PREFIX: "/some",
      GIT_COMMON_DIR: "/some/.git",
      OTHER_VAR: "preserved",
    };
    // biome-ignore lint/suspicious/noExplicitAny: test seam — temporarily swap process.env
    (process as any).env = stubbed;
    try {
      const env = sanitizedGitEnv();
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_WORK_TREE).toBeUndefined();
      expect(env.GIT_INDEX_FILE).toBeUndefined();
      expect(env.GIT_PREFIX).toBeUndefined();
      expect(env.GIT_COMMON_DIR).toBeUndefined();
      expect(env.OTHER_VAR).toBe("preserved");
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: restore process.env
      (process as any).env = original;
    }
  });

  test("injects identity + commit.gpgsign=false so test git calls work without writing .git/config", () => {
    const env = sanitizedGitEnv();
    expect(env.GIT_AUTHOR_NAME).toBe("Evolving Test");
    expect(env.GIT_AUTHOR_EMAIL).toBe("test@evolving.local");
    expect(env.GIT_COMMITTER_NAME).toBe("Evolving Test");
    expect(env.GIT_COMMITTER_EMAIL).toBe("test@evolving.local");
    // GIT_CONFIG_COUNT/KEY_n/VALUE_n is git's documented mechanism for
    // injecting in-memory config — equivalent to `-c commit.gpgsign=false`
    // on every invocation.
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("commit.gpgsign");
    expect(env.GIT_CONFIG_VALUE_0).toBe("false");
  });

  test("clears inherited GIT_CONFIG_* slots so our COUNT=1 isn't shadowed", () => {
    const original = process.env;
    const stubbed = {
      ...original,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/tmp/evil-hooks",
      GIT_CONFIG_KEY_1: "user.email",
      GIT_CONFIG_VALUE_1: "leaked@example.com",
    };
    // biome-ignore lint/suspicious/noExplicitAny: test seam — temporarily swap process.env
    (process as any).env = stubbed;
    try {
      const env = sanitizedGitEnv();
      // Our injection overrides whatever the parent set.
      expect(env.GIT_CONFIG_COUNT).toBe("1");
      expect(env.GIT_CONFIG_KEY_0).toBe("commit.gpgsign");
      expect(env.GIT_CONFIG_VALUE_0).toBe("false");
      // The parent's KEY_1/VALUE_1 must not survive — otherwise git
      // would still read `user.email=leaked@example.com` from slot 1
      // if some other code later bumped COUNT.
      expect(env.GIT_CONFIG_KEY_1).toBeUndefined();
      expect(env.GIT_CONFIG_VALUE_1).toBeUndefined();
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: restore process.env
      (process as any).env = original;
    }
  });
});

describe("composeGitCeiling + module-load side effect", () => {
  test("returns the tmpdir path when no existing ceiling is set", () => {
    expect(composeGitCeiling("/var/folders/zz/T", undefined)).toBe("/var/folders/zz/T");
  });

  test("prepends the tmpdir path to any preexisting ceiling so user shell config is preserved", () => {
    expect(composeGitCeiling("/var/folders/zz/T", "/etc/git-stop:/opt/repos")).toBe(
      "/var/folders/zz/T:/etc/git-stop:/opt/repos",
    );
  });

  test("import-time side effect installed the tmpdir ceiling on process.env", () => {
    // Importing the helper module runs the side effect at load time.
    // Verify the live env var includes the (resolved) tmpdir so any git
    // child spawned from this test process stops its parent-walk at the
    // tmpdir boundary — required for `assertInsideGitRepo` tests to
    // pass when TMPDIR is rewritten into the user repo by the sandbox.
    const installed = process.env.GIT_CEILING_DIRECTORIES;
    expect(installed).toBeDefined();
    if (installed) {
      const head = installed.split(":")[0];
      expect(head).toBe(tmpdir());
    }
  });
});
