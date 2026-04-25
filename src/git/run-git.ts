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

// Env vars git exports when running hooks (and which any nested git
// invocation will silently honor, ignoring our `cwd`). If we don't strip
// them, a hook-driven `bun test` run would have its sandbox `git init`
// and `git commit` calls write into the outer repo. Stripping them at
// the spawn boundary is defense-in-depth: the hook also unsets them, but
// this guards against any caller env we don't control.
const GIT_ENV_VARS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
] as const;

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of GIT_ENV_VARS_TO_STRIP) delete env[key];
  return env;
}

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
    const child = spawn("git", [...LEADING_FLAGS, ...args], { cwd, env: sanitizedEnv() });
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
