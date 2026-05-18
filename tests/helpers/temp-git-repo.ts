import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Scope git's repo-discovery walk to the `os.tmpdir()` boundary for
 * every git invocation in this test process (and any children it
 * spawns via inherit-env).
 *
 * Why: when the test suite runs as the baseline command for `evolving
 * run`, the sandbox rewrites `TMPDIR` to
 * `<userRepo>/.evolving/runs/<runId>/sandbox-tmp/`. Any subdir of that
 * is structurally inside the user repo's working tree, so
 * `git rev-parse --is-inside-work-tree` walks up from the tmp dir and
 * finds the user repo's `.git` — breaking tests that intentionally
 * probe "is this cwd outside any git repo?". `GIT_CEILING_DIRECTORIES`
 * tells git to stop the upward walk at the listed directories,
 * without affecting discovery WITHIN the ceiling (a `git init`'d tmp
 * repo at `tmpdir/foo/` is still findable from `tmpdir/foo/bar/`).
 *
 * On the host this is a no-op: `tmpdir()` (typically
 * `/var/folders/...` on macOS, `/tmp` on Linux) is already outside any
 * git repo, so the ceiling is never exercised.
 *
 * Prepend rather than overwrite to respect any ceiling the user
 * configured at their shell level.
 */
export function composeGitCeiling(tmpdirPath: string, existing: string | undefined): string {
  const ceiling = resolve(tmpdirPath);
  return existing ? `${ceiling}:${existing}` : ceiling;
}

process.env.GIT_CEILING_DIRECTORIES = composeGitCeiling(
  tmpdir(),
  process.env.GIT_CEILING_DIRECTORIES,
);

/**
 * Identity + config injected into every test-suite git invocation via
 * environment variables instead of `git config --local`.
 *
 * Why env, not file: ASRT's macOS sandbox profile applies a mandatory
 * `**\/.git/config` write deny to every confined process. Writing
 * `<tmprepo>/.git/config` therefore fails with `Operation not permitted`
 * whenever the test suite runs inside `evolving run` (where `bun test`
 * is the configured baseline command). `GIT_AUTHOR_*` / `GIT_COMMITTER_*`
 * provide identity without touching any config file; `GIT_CONFIG_COUNT`
 * + `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` inject in-memory config
 * entries that override the user's global `commit.gpgsign` (so test
 * commits don't try to invoke gpg on hosts that opt into signing).
 */
const INJECTED_GIT_ENV = {
  GIT_AUTHOR_NAME: "Evolving Test",
  GIT_AUTHOR_EMAIL: "test@evolving.local",
  GIT_COMMITTER_NAME: "Evolving Test",
  GIT_COMMITTER_EMAIL: "test@evolving.local",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
} as const;

/**
 * Apply {@link INJECTED_GIT_ENV} to the test process's own env so any `git`
 * subprocess spawned WITHOUT an explicit `env` option (notably `runGit`
 * inside `initCommand` -> `commitScaffold`, which the run/init e2e tests
 * exercise via the production code path) inherits a deterministic identity.
 *
 * Without this, on a CI runner with no global `user.email`/`user.name` the
 * scaffold commit fails, init returns `git-error`, the init rollback
 * removes the worktree, and downstream test setup writing into the now-
 * missing worktree crashes with ENOENT.
 *
 * Strip-then-inject mirrors `sanitizedGitEnv()`'s discipline so a parent
 * shell's pre-existing `GIT_CONFIG_COUNT` (and the matching key/value
 * slots) can't shadow our `COUNT=1` entry.
 */
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_CONFIG_")) delete process.env[key];
}
Object.assign(process.env, INJECTED_GIT_ENV);

/**
 * Postcondition guard: every `git init` in the test suite must run against a
 * path inside `os.tmpdir()`. If a programming error or env-var leak (see
 * `sanitizedGitEnv` below) ever pointed git at the host repo, this
 * assertion fires before git can touch the host worktree.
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
 * pre-push hook). Without this, `git init` here silently targets the
 * outer repo's gitdir/index.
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
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_VARS_TO_STRIP) delete env[key];
  // Clear any inherited GIT_CONFIG_* slots so our `GIT_CONFIG_COUNT=1`
  // below isn't shadowed by a higher-count set from the parent process.
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_")) delete env[key];
  }
  return { ...env, ...INJECTED_GIT_ENV };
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
    // `--template=` (empty) skips copying hook samples into `.git/hooks/`.
    // ASRT's macOS sandbox enforces a mandatory `**\/.git/hooks/**` write
    // deny, so the template copy would fail under `evolving run`. The
    // samples are inert by default; tests never depend on them.
    runSync(repoPath, "git", ["init", "--template=", "-q", "-b", "main"]);
    await setup(repoPath);
    await testFn(repoPath);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
}
