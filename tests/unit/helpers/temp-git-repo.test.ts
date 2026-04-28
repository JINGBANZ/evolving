import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertInsideTmpdir, sanitizedGitEnv } from "../../helpers/temp-git-repo.js";

describe("assertInsideTmpdir", () => {
  test("accepts a path inside os.tmpdir()", () => {
    expect(() => assertInsideTmpdir(join(tmpdir(), "some-test-dir"))).not.toThrow();
  });

  test("accepts the tmpdir root itself", () => {
    expect(() => assertInsideTmpdir(tmpdir())).not.toThrow();
  });

  test("rejects a path outside the tmpdir", () => {
    // The host repo's path — exactly the case the guard exists to catch.
    expect(() => assertInsideTmpdir("/Users/forrest/workplace/evolving")).toThrow(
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
});
