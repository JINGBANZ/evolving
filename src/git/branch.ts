/**
 * Branch-safety primitives. The orchestrator uses these to enforce
 * spec §8's branch-safety rule: only operate on `evolving/<runId>`,
 * never on the user's main branch, and refuse to start with a dirty
 * working tree.
 *
 *   - `getCurrentBranch(cwd)` reads HEAD's branch name. Throws if
 *     HEAD is detached.
 *   - `verifyOnBranch(cwd, expected)` is a sharp guard the cycle loop
 *     calls before and after each phase. Throws `BranchSafetyError`
 *     when off-branch.
 *   - `isCleanWorkingTree(cwd)` asserts no tracked changes and no
 *     untracked-but-trackable files exist. Used at startup; a dirty
 *     tree means the user has work in flight that we won't risk
 *     entangling.
 */

import { GitError, runGit } from "./run-git.js";

export class BranchSafetyError extends Error {
  constructor(
    message: string,
    public readonly expected: string,
    public readonly actual: string,
  ) {
    super(message);
    this.name = "BranchSafetyError";
  }
}

export async function getCurrentBranch(cwd: string): Promise<string> {
  const ref = (await runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"])).trim();
  // `refs/heads/feature/x` → `feature/x`
  return ref.replace(/^refs\/heads\//, "");
}

export async function verifyOnBranch(cwd: string, expected: string): Promise<void> {
  let actual: string;
  try {
    actual = await getCurrentBranch(cwd);
  } catch (err) {
    // `git symbolic-ref --quiet HEAD` exits with code 1 specifically when
    // HEAD is detached. Other failures (binary missing, corrupt repo,
    // permission errors) get distinct exit codes and we let them bubble
    // up — misclassifying a broken git as a detached HEAD would mislead
    // the orchestrator's debugging.
    if (err instanceof GitError && err.exitCode === 1) {
      throw new BranchSafetyError(
        `HEAD is detached; expected '${expected}'`,
        expected,
        "(detached)",
      );
    }
    throw err;
  }
  if (actual !== expected) {
    throw new BranchSafetyError(
      `expected to be on branch '${expected}', got '${actual}'`,
      expected,
      actual,
    );
  }
}

export async function isCleanWorkingTree(cwd: string): Promise<boolean> {
  // `--porcelain=v1 --untracked-files=normal` lists every modified, staged, or
  // untracked path. Empty output ⇒ clean. We deliberately pick `normal`, not
  // `all`, so untracked subdirectory contents collapse into one entry.
  const out = await runGit(cwd, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  return out.trim().length === 0;
}
