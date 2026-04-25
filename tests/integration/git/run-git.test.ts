import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitError, runGit } from "../../../src/git/run-git.js";
import { withTempGitRepo } from "../../helpers/temp-git-repo.js";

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
