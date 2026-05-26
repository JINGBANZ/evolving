/**
 * `assertGitError` — rethrow anything that is not a `GitError`, narrowing
 * the value to `GitError` for the code that follows. Centralizes the
 * `if (!(err instanceof GitError)) throw err;` guard that catch blocks
 * around `runGit` calls previously repeated verbatim. Using an assertion
 * function gives each call site a narrowed `GitError` type after the call,
 * matching the repo's established helper-extraction pattern (errno-code,
 * error-message).
 */

import { GitError } from "./run-git.js";

export function assertGitError(err: unknown): asserts err is GitError {
  if (!(err instanceof GitError)) throw err;
}
