/**
 * Shared `git` subprocess helper. All git plumbing modules under
 * `src/git/` use this to spawn git, capture stdout/stderr, and reject
 * a non-zero exit as a structured error.
 *
 * `--no-optional-locks` keeps these read-only/fast-path calls from
 * acquiring locks that could deadlock with a concurrent user-initiated
 * git operation in the same repo (e.g. a commit/pull while the
 * orchestrator is mid-cycle). Mutating commands like `git reset` accept
 * the flag too — it's a no-op for them.
 */

import { spawn } from "node:child_process";

// Flags here MUST come before the subcommand. `--no-optional-locks` is a
// top-level git flag (e.g., `git --no-optional-locks status`); placing it
// after the subcommand would make git treat it as a subcommand argument
// and silently break the lock-avoidance contract. Reviewers: do not
// re-order the spread in `runGit` below.
const LEADING_FLAGS = ["--no-optional-locks"];

export class GitError extends Error {
  constructor(
    message: string,
    public readonly args: readonly string[],
    public readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export class NotAGitRepoError extends Error {
  constructor(public readonly cwd: string) {
    super(`'${cwd}' is not inside a git repository — run \`git init\` first`);
    this.name = "NotAGitRepoError";
  }
}

/**
 * Throws `NotAGitRepoError` if `cwd` is not inside a git **working tree**.
 * The stdout check rejects a `cwd` that points at the `.git/` directory
 * itself: `git rev-parse --is-inside-work-tree` exits 0 there but prints
 * `false`. Exit-code failures (no repo at all) come through as `GitError`.
 */
export async function assertInsideGitWorkTree(cwd: string): Promise<void> {
  let out: string;
  try {
    out = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  } catch (err) {
    if (err instanceof GitError) throw new NotAGitRepoError(cwd);
    throw err;
  }
  if (out.trim() !== "true") throw new NotAGitRepoError(cwd);
}

export function runGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...LEADING_FLAGS, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      reject(new GitError(`failed to spawn git: ${err.message}`, args, null));
    });
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else
        reject(new GitError(`git ${args.join(" ")} exited ${code}: ${stderr.trim()}`, args, code));
    });
  });
}
