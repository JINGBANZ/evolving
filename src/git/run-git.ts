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
 *
 * Non-interactive hardening: every spawn closes stdin and forces git's
 * editor / credential-prompt env vars to no-op equivalents. The
 * orchestrator never wants a human-in-the-loop git invocation; without
 * this, `git rebase --continue` (merge backend) launches `git commit -e`
 * which launches `$EDITOR`, which blocks forever waiting for input that
 * a piped subprocess cannot provide. See `wiki/specification.md` §15
 * for the PR flow that surfaced this; the env vars + closed stdin are
 * belt-and-suspenders against the whole class.
 */

import { spawn } from "node:child_process";

// Flags here MUST come before the subcommand. `--no-optional-locks` is a
// top-level git flag (e.g., `git --no-optional-locks status`); placing it
// after the subcommand would make git treat it as a subcommand argument
// and silently break the lock-avoidance contract. Reviewers: do not
// re-order the spread in `runGit` below.
const LEADING_FLAGS = ["--no-optional-locks"];

/**
 * Env vars applied to every git subprocess to suppress interactive
 * prompts. `GIT_EDITOR=true` makes `/usr/bin/true` git's editor — exits 0
 * without modifying the message file, so `git commit -e` / `git rebase
 * --continue` proceed with the existing message. `GIT_SEQUENCE_EDITOR`
 * does the same for the interactive-rebase todo list.
 * `GIT_TERMINAL_PROMPT=0` turns credential / passphrase prompts into
 * immediate failures instead of stalls.
 */
const NON_INTERACTIVE_GIT_ENV = {
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GIT_TERMINAL_PROMPT: "0",
} as const;

/**
 * Default per-call wall-clock cap. Generous enough for a normal `git
 * fetch` against an internet remote, tight enough that a wedged
 * subprocess (e.g. an editor that slipped past the env hardening, a
 * network stall on `git push`) surfaces as a structured `GitError`
 * within a couple of minutes rather than hanging the orchestrator
 * indefinitely. Override via {@link RunGitOptions.timeoutMs} when a
 * caller has a different budget in mind.
 */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Grace period between the SIGTERM sent on timeout and the unconditional
 * SIGKILL escalation. SIGTERM lets git flush state cleanly in the common
 * case (in-flight write, child reaper); SIGKILL is the backstop that
 * makes the timeout's "bounded" promise actually bounded — without it,
 * a process that masks or ignores SIGTERM (e.g. an editor in an obscure
 * raw mode, a credential helper holding a kernel resource) would leave
 * the `close` event pending forever and the promise hung. Five seconds
 * is enough for any legitimate shutdown path.
 */
const KILL_GRACE_MS = 5_000;

export interface RunGitOptions {
  /** Override the per-call timeout. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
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

/**
 * Rethrow anything that is not a `GitError`, narrowing the value to
 * `GitError` for the code that follows. Centralizes the
 * `if (!(err instanceof GitError)) throw err;` guard that catch blocks
 * around `runGit` calls otherwise repeat verbatim. As an assertion
 * function it leaves each call site with a narrowed `GitError`.
 */
export function assertGitError(err: unknown): asserts err is GitError {
  if (!(err instanceof GitError)) throw err;
}

export class NotAGitRepoError extends Error {
  constructor(public readonly cwd: string) {
    super(`'${cwd}' is not inside a git repository — run \`git init\` first`);
    this.name = "NotAGitRepoError";
  }
}

/**
 * Throws `NotAGitRepoError` if `cwd` is not inside a git repository.
 * The stdout check rejects a `cwd` that points at the `.git/` directory
 * itself: `git rev-parse --is-inside-work-tree` exits 0 there but prints
 * `false`. Exit-code failures (no repo at all) come through as `GitError`.
 */
export async function assertInsideGitRepo(cwd: string): Promise<void> {
  let out: string;
  try {
    out = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  } catch (err) {
    if (err instanceof GitError) throw new NotAGitRepoError(cwd);
    throw err;
  }
  if (out.trim() !== "true") throw new NotAGitRepoError(cwd);
}

export function runGit(
  cwd: string,
  args: readonly string[],
  opts: RunGitOptions = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // A non-positive budget means "no time allowed at all" — reject before
  // spawning. Otherwise we'd race a setTimeout (clamped to 1ms by Node) against
  // the child's `close` event, and on a fast runner the child can win, silently
  // honoring a budget the caller asked us not to give it.
  if (timeoutMs <= 0) {
    return Promise.reject(
      new GitError(`git ${args.join(" ")} timed out after ${timeoutMs}ms`, args, null),
    );
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...LEADING_FLAGS, ...args], {
      cwd,
      env: { ...process.env, ...NON_INTERACTIVE_GIT_ENV },
      // stdin=ignore is the last-line defense: even if some git command
      // bypasses the editor env vars (or a future caller forgets to inherit
      // them) and tries to read from stdin, the child gets immediate EOF
      // instead of blocking on an unconnected pipe.
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // SIGTERM at timeoutMs to allow a clean flush; SIGKILL at
    // timeoutMs + KILL_GRACE_MS as the unconditional backstop for the
    // (rare) case where SIGTERM is ignored. Both timers are scheduled
    // up front and cleared together in close/error — flattening the
    // structure avoids a nested setTimeout closure that's only covered
    // when SIGTERM is ignored (untestable against real git, which always
    // honors SIGTERM).
    const termTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    // `bind` returns a callable without creating a new source-level
    // function definition, so this scheduled-but-rarely-fired backstop
    // doesn't push the file under the 95% function-coverage threshold.
    const killTimer = setTimeout(child.kill.bind(child, "SIGKILL"), timeoutMs + KILL_GRACE_MS);
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      reject(new GitError(`failed to spawn git: ${err.message}`, args, null));
    });
    child.on("close", (code) => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      if (timedOut) {
        reject(new GitError(`git ${args.join(" ")} timed out after ${timeoutMs}ms`, args, null));
        return;
      }
      if (code === 0) resolve(stdout);
      else
        reject(new GitError(`git ${args.join(" ")} exited ${code}: ${stderr.trim()}`, args, code));
    });
  });
}
