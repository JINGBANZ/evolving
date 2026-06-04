/**
 * Cycle-checkpoint git primitives. The orchestrator captures the
 * current commit hash at the start of every cycle (`getCurrentCommitHash`)
 * and resets to it on any `discard` — a Gatekeeper verdict or a
 * failure-origin discard (`resetToCommit`).
 *
 * `resetToCommit` runs `git reset --hard <hash>` — restoring tracked files
 * only, never touching untracked ones. That split matters because the same
 * primitive runs against two very different trees:
 *
 *   - The **user's own checkout** (non-isolated runs). Here untracked files
 *     are the user's editor scratch, `.env`, build artifacts — a failed
 *     cycle must not destroy them (spec §6). So reset alone, no clean.
 *   - The **disposable managed worktree** at `.evolving/worktrees/<run>/`
 *     (the production shape). It holds no user scratch; any untracked file
 *     is agent residue. Leaving it behind is exactly how an orphan survives
 *     to defeat the next Scout and get a busted commit kept (ADR 028). There
 *     the orchestrator pairs the preflight reset with `cleanWorktree` so
 *     every cycle starts from a pristine tree.
 *
 * `cleanWorktree` is therefore gated to the managed worktree by the caller
 * (`cleanIfWorktree` in run-cycle); the primitive itself is unconditional.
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
 * Removes untracked files and directories from `cwd`. Uses `git clean -fd`
 * with **no `-x`**, so `.gitignore` is honored: `node_modules/`, `coverage/`,
 * and everything under `.evolving/` survive — only untracked-but-trackable
 * paths (agent residue) are wiped.
 *
 * Caller-gated to the disposable managed worktree (see the module header and
 * `cleanIfWorktree`); it must never run against the user's own checkout.
 */
export async function cleanWorktree(cwd: string): Promise<void> {
  await runGit(cwd, ["clean", "-fd"]);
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
