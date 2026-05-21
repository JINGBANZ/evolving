/**
 * Cycle-checkpoint git primitives. The orchestrator captures the
 * current commit hash at the start of every cycle (`getCurrentCommitHash`)
 * and resets to it on `discard` / `crash` (`resetToCommit`).
 *
 * `resetToCommit` runs `git reset --hard <hash>` — and **deliberately
 * does not** call `git clean -fd`. Per spec §6: untracked files (the
 * user's editor scratch, `.env`, build artifacts) are not part of the
 * cycle's tracked work, and a failed cycle must not destroy them.
 * Tracked-file reversion is sufficient because the Worker's writes are
 * all to tracked paths (enforced by `writeFile` + the path-scoped
 * commit). The lockfile, log, and anything under `.evolving/` that's
 * gitignored survives unchanged.
 */

import { runGit } from "./run-git.js";

export async function getCurrentCommitHash(cwd: string): Promise<string> {
  const out = await runGit(cwd, ["rev-parse", "HEAD"]);
  return out.trim();
}

export async function resetToCommit(cwd: string, hash: string): Promise<void> {
  await runGit(cwd, ["reset", "--hard", hash]);
}

/**
 * Returns the porcelain status lines for `cwd`. An empty array means the
 * worktree exactly matches HEAD — no modifications, no staged-but-uncommitted
 * entries, no untracked-but-not-ignored files.
 *
 * The orchestrator calls this after the Worker commits and before running
 * post-work tests. The Worker is contracted to commit every file it touches
 * (path-scoped `git add <task.where...>`); a non-empty result means the
 * Worker under-staged — typically `git commit -am` / `git add -u`, which
 * silently drop new files. Without the assertion, post-work tests run
 * against the on-disk worktree while the commit ships broken imports.
 *
 * Gitignored paths (`.evolving/runs/`, `node_modules/`, etc.) never appear
 * here because `git status` ignores them by default.
 */
export async function getDirtyPathsAtHead(cwd: string): Promise<readonly string[]> {
  const out = await runGit(cwd, ["status", "--porcelain"]);
  return out
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}
