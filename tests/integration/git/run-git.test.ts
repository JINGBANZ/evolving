import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    // `timeoutMs: 0` short-circuits in runGit without spawning — the only
    // deterministic way to exercise the timeout path. (A real time-based
    // trigger would race a setTimeout, clamped to 1ms by Node, against the
    // child's `close` event; on a fast runner the child can win.)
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

  test("SIGTERM fires when a slow git child exceeds a real timeoutMs", async () => {
    // Covers the timer→SIGTERM→close path that the timeoutMs<=0 fast-path
    // skips. A pre-commit hook with `sleep 1` keeps git alive long enough for
    // the 50ms timer to fire deterministically; once SIGTERM hits git, git
    // exits, and the hook releases the pipes ~1s later so Node's `close` event
    // can fire (SIGTERM doesn't propagate to hooks — git's children only let
    // go when they finish). Bounded well under bun's 5s default test timeout.
    //
    // The hook lives OUTSIDE `.git/` (in a sibling dir, reached via
    // `core.hooksPath`) rather than the conventional `.git/hooks/`: ASRT's
    // macOS sandbox enforces a mandatory `**\/.git/hooks/**` write deny on
    // every confined process, with no per-profile opt-out (unlike the
    // `.git/config` deny). Writing `.git/hooks/pre-commit` therefore fails
    // with EPERM whenever this suite runs as the baseline command under
    // `evolving run` — i.e. evolving evolving itself. `core.hooksPath` keeps
    // the hook in `sandboxTmp` (an allowed write root) while still exercising
    // the same git-hook-keeps-the-child-alive behavior.
    await withTempGitRepo(
      async (repo) => {
        const hooksDir = join(repo, "git-hooks");
        mkdirSync(hooksDir, { recursive: true });
        const hook = join(hooksDir, "pre-commit");
        writeFileSync(hook, "#!/bin/sh\nsleep 1\n");
        chmodSync(hook, 0o755);
      },
      async (repo) => {
        let caught: GitError | null = null;
        try {
          await runGit(
            repo,
            [
              "-c",
              `core.hooksPath=${join(repo, "git-hooks")}`,
              "commit",
              "--allow-empty",
              "-m",
              "x",
            ],
            { timeoutMs: 50 },
          );
        } catch (err) {
          caught = err as GitError;
        }
        expect(caught).toBeInstanceOf(GitError);
        expect(caught?.exitCode).toBeNull();
        expect(caught?.message).toContain("timed out after 50ms");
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
