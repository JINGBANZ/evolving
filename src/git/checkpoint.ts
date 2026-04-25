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
