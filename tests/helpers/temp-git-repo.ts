import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Postcondition guard: every `git config --local` and `git init` in the test
 * suite must run against a path inside `os.tmpdir()`. If a programming error
 * or env-var leak (see `sanitizedEnv` below) ever pointed git at the host
 * repo, this assertion fires before git can touch `.git/config`.
 *
 * Exported so the per-file helpers in `tests/e2e/**` can share the same
 * defensive boundary.
 */
export function assertInsideTmpdir(path: string): void {
  const real = resolve(path);
  const tmp = resolve(tmpdir());
  if (!real.startsWith(`${tmp}/`) && real !== tmp) {
    throw new Error(
      `refusing to run test git operations outside ${tmp}: got ${real}. This guard exists to prevent the test suite from corrupting the host repository's .git/config.`,
    );
  }
}

/**
 * Strip GIT_* env vars inherited from a parent git invocation (e.g. a
 * pre-push hook). Without this, `git init` and `git config --local` here
 * silently target the outer repo's gitdir/index — `git config --local`
 * ignores the `cwd` argument when `GIT_DIR` is set in the environment.
 *
 * `.husky/pre-push` does its own strip, but it (a) misses `GIT_COMMON_DIR`
 * and (b) only protects test runs invoked from `git push` — a manual
 * `bun test` after some other git tool exported these vars re-opens the
 * leak. Sanitizing here closes both.
 */
const GIT_ENV_VARS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
] as const;

export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of GIT_ENV_VARS_TO_STRIP) delete env[key];
  return env;
}

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  }
}

export async function withTempGitRepo(
  setup: (repoPath: string) => Promise<void>,
  testFn: (repoPath: string) => Promise<void>,
): Promise<void> {
  const repoPath = mkdtempSync(join(tmpdir(), "evolving-test-"));
  assertInsideTmpdir(repoPath);
  try {
    runSync(repoPath, "git", ["init", "-q", "-b", "main"]);
    runSync(repoPath, "git", ["config", "--local", "user.email", "test@evolving.local"]);
    runSync(repoPath, "git", ["config", "--local", "user.name", "Evolving Test"]);
    runSync(repoPath, "git", ["config", "--local", "commit.gpgsign", "false"]);
    await setup(repoPath);
    await testFn(repoPath);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
}
