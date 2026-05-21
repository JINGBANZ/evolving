import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertInsideGitRepo,
  GitError,
  NotAGitRepoError,
  runGit,
} from "../../../src/git/run-git.js";
import { assertInsideTmpdir, withTempGitRepo } from "../../helpers/temp-git-repo.js";

describe("runGit", () => {
  test("returns stdout on success", async () => {
    await withTempGitRepo(
      async () => {
        // empty setup
      },
      async (repo) => {
        const out = await runGit(repo, ["status", "--porcelain"]);
        expect(out).toBe("");
      },
    );
  });

  test("throws GitError on non-zero exit, including args and code", async () => {
    await withTempGitRepo(
      async () => {},
      async (repo) => {
        let caught: GitError | null = null;
        try {
          await runGit(repo, ["rev-parse", "no-such-ref"]);
        } catch (err) {
          caught = err as GitError;
        }
        expect(caught).toBeInstanceOf(GitError);
        expect(caught?.args).toEqual(["rev-parse", "no-such-ref"]);
        expect(caught?.exitCode).not.toBe(0);
      },
    );
  });

  test("assertInsideGitRepo resolves inside a real repo", async () => {
    await withTempGitRepo(
      async () => {},
      async (repo) => {
        await expect(assertInsideGitRepo(repo)).resolves.toBeUndefined();
      },
    );
  });

  test("assertInsideGitRepo rejects when cwd is the .git/ directory itself", async () => {
    // `git rev-parse --is-inside-work-tree` exits 0 with stdout `false`
    // when run from inside `.git/`. Without the stdout check the precheck
    // would slip a `.git/` cwd past as "valid", then fail downstream.
    await withTempGitRepo(
      async () => {},
      async (repo) => {
        let caught: unknown = null;
        try {
          await assertInsideGitRepo(join(repo, ".git"));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(NotAGitRepoError);
      },
    );
  });

  test("assertInsideGitRepo throws NotAGitRepoError outside a repo", async () => {
    // A fresh empty tmpdir — git's parent-walk won't find a .git in /tmp.
    const bare = mkdtempSync(join(tmpdir(), "evolving-not-a-repo-"));
    assertInsideTmpdir(bare);
    try {
      let caught: unknown = null;
      try {
        await assertInsideGitRepo(bare);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotAGitRepoError);
      expect((caught as NotAGitRepoError).cwd).toBe(bare);
      expect((caught as Error).message).toContain("not inside a git repository");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  test("times out and rejects with GitError when command exceeds timeoutMs", async () => {
    // `timeoutMs: 0` is the safest deterministic trigger: a zero-delay
    // setTimeout fires on the next macrotask, which (in Node's event
    // loop) always lands before the child's `close` event for a freshly
    // spawned subprocess — even one that exits as fast as `git status`.
    // A larger value like `1` is probabilistic on a ramfs or warm cache.
    await withTempGitRepo(
      async () => {},
      async (repo) => {
        let caught: GitError | null = null;
        try {
          await runGit(repo, ["status"], { timeoutMs: 0 });
        } catch (err) {
          caught = err as GitError;
        }
        expect(caught).toBeInstanceOf(GitError);
        expect(caught?.exitCode).toBeNull();
        expect(caught?.message).toContain("timed out after 0ms");
        expect(caught?.args).toEqual(["status"]);
      },
    );
  });

  test("rejects with GitError(exitCode=null) when spawn fails (cwd does not exist)", async () => {
    // child_process.spawn emits 'error' (not a non-zero exit) when the cwd
    // is missing — exercises the on('error') path that exit-code failures
    // skip past. Per-run ghost path (Date.now) so a stray directory in /tmp
    // can't accidentally turn this into a different test.
    const ghostCwd = join(tmpdir(), `evolving-rungit-ghost-${Date.now()}`);
    let caught: GitError | null = null;
    try {
      await runGit(ghostCwd, ["status"]);
    } catch (err) {
      caught = err as GitError;
    }
    expect(caught).toBeInstanceOf(GitError);
    expect(caught?.exitCode).toBeNull();
    expect(caught?.message).toContain("failed to spawn git");
  });
});
