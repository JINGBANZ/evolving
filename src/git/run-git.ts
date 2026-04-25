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

const SAFE_FLAGS = ["--no-optional-locks"];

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

export function runGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...SAFE_FLAGS, ...args], { cwd });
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
