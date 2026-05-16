import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BranchSafetyError,
  getCurrentBranch,
  isCleanWorkingTree,
  verifyOnBranch,
} from "../../../src/git/branch.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function commitInitial(repo: string): Promise<void> {
  writeFileSync(join(repo, "a.txt"), "x");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
}

describe("getCurrentBranch", () => {
  test("returns the current branch name", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      expect(await getCurrentBranch(repo)).toBe("main");
    });
  });

  test("strips refs/heads/ prefix for nested branch names", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      git(repo, ["checkout", "-b", "evolving/perf"]);
      expect(await getCurrentBranch(repo)).toBe("evolving/perf");
    });
  });

  test("throws when HEAD is detached", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const sha = git(repo, ["rev-parse", "HEAD"]);
      git(repo, ["checkout", "--detach", sha]);
      expect(getCurrentBranch(repo)).rejects.toThrow();
    });
  });
});

describe("verifyOnBranch", () => {
  test("succeeds when on the expected branch", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      git(repo, ["checkout", "-b", "evolving/main"]);
      await verifyOnBranch(repo, "evolving/main"); // throws on failure
    });
  });

  test("throws BranchSafetyError when on the wrong branch", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      let caught: BranchSafetyError | null = null;
      try {
        await verifyOnBranch(repo, "evolving/main");
      } catch (err) {
        caught = err as BranchSafetyError;
      }
      expect(caught).toBeInstanceOf(BranchSafetyError);
      expect(caught?.expected).toBe("evolving/main");
      expect(caught?.actual).toBe("main");
    });
  });

  test("throws BranchSafetyError on detached HEAD", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const sha = git(repo, ["rev-parse", "HEAD"]);
      git(repo, ["checkout", "--detach", sha]);
      let caught: BranchSafetyError | null = null;
      try {
        await verifyOnBranch(repo, "main");
      } catch (err) {
        caught = err as BranchSafetyError;
      }
      expect(caught).toBeInstanceOf(BranchSafetyError);
      expect(caught?.actual).toBe("(detached)");
    });
  });
});

describe("isCleanWorkingTree", () => {
  test("returns true on a freshly-committed repo", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      expect(await isCleanWorkingTree(repo)).toBe(true);
    });
  });

  test("returns false when there are unstaged tracked changes", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      writeFileSync(join(repo, "a.txt"), "modified");
      expect(await isCleanWorkingTree(repo)).toBe(false);
    });
  });

  test("returns false when there are untracked files", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      writeFileSync(join(repo, "new.txt"), "x");
      expect(await isCleanWorkingTree(repo)).toBe(false);
    });
  });

  test("returns false when there are staged-but-uncommitted changes", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      writeFileSync(join(repo, "a.txt"), "modified");
      git(repo, ["add", "a.txt"]);
      expect(await isCleanWorkingTree(repo)).toBe(false);
    });
  });

  test("returns true when only gitignored files exist", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      writeFileSync(join(repo, ".gitignore"), "scratch.log\n");
      git(repo, ["add", ".gitignore"]);
      git(repo, ["commit", "-m", "ignore"]);
      writeFileSync(join(repo, "scratch.log"), "noise");
      expect(await isCleanWorkingTree(repo)).toBe(true);
    });
  });
});
