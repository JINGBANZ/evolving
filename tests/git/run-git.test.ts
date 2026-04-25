import { describe, expect, test } from "bun:test";
import { GitError, runGit } from "../../src/git/run-git.js";
import { withTempGitRepo } from "../helpers/temp-git-repo.js";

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
});
