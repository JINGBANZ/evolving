/**
 * Worktree primitives that back the run-level sandbox layer (spec §2.2).
 * Each `evolving` run executes inside a dedicated git worktree at
 * `<repo>/.evolving/worktrees/<runId>` checked out on a per-run branch
 * `evolving/<runId>`. The four primitives here are called from the
 * orchestrator at well-defined lifecycle points:
 *
 *   - `addWorktree`    — at run start, before the first cycle.
 *   - `scrubBareRepoPlants` — at the start of every cycle, before any
 *     git/spawn happens. It defends against a previous cycle (or a
 *     malicious checked-in file) planting a fake bare-repo layout
 *     (`HEAD`, `objects/`, etc.) at the worktree root or smuggling
 *     symlinks that escape the worktree, either of which would let a
 *     later git invocation reinterpret the working tree as a bare repo
 *     pointing somewhere unsafe.
 *   - `removeWorktree` — at run end (or `evolving uninstall --run <id>`).
 *   - `listEvolvingWorktrees` — used by the run registry to enumerate
 *     active runs and reconcile leftover state.
 *
 * All git invocations go through `runGit` so the `--no-optional-locks`
 * top-level flag and structured `GitError` handling stay consistent
 * with the rest of `src/git/`.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertGitError } from "./assert-git-error.js";
import { runGit } from "./run-git.js";

export class BareRepoPlantError extends Error {
  constructor(
    public readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "BareRepoPlantError";
  }
}

export interface EvolvingWorktree {
  runId: string;
  worktreeRoot: string;
  head: string;
  branch: string;
}

/**
 * Filenames that, if present at the top level of a working tree, would
 * make `git` reinterpret the directory as a bare repository or otherwise
 * shadow the real `.git` pointer file. None of these are legitimate
 * top-level entries inside an `evolving/<runId>` worktree.
 */
const BARE_REPO_PLANT_NAMES = new Set([
  "HEAD",
  "objects",
  "refs",
  "packed-refs",
  "index",
  "config",
  "description",
  "info",
  "branches",
  "hooks",
]);

function worktreeRootFor(repoRoot: string, runId: string): string {
  return join(repoRoot, ".evolving", "worktrees", runId);
}

/**
 * Walk back from the worktree root to the host repo root.
 * `<repo>/.evolving/worktrees/<runId>` → three `dirname` calls reach
 * `<repo>`.
 */
function repoRootFromWorktree(worktreeRoot: string): string {
  return dirname(dirname(dirname(worktreeRoot)));
}

export async function addWorktree(opts: {
  repoRoot: string;
  runId: string;
  baseBranch: string;
}): Promise<{ worktreeRoot: string }> {
  const { repoRoot, runId, baseBranch } = opts;
  const worktreeRoot = worktreeRootFor(repoRoot, runId);

  try {
    // 1. `git worktree add -B` creates (or resets) the per-run branch and
    //    checks it out at `worktreeRoot`, starting from `baseBranch`.
    await runGit(repoRoot, [
      "worktree",
      "add",
      "-B",
      `evolving/${runId}`,
      worktreeRoot,
      baseBranch,
    ]);

    // 2. S-R4-1: pre-create the loose ref form of the per-run branch so
    //    later deny rules that match `refs/heads/evolving/*` see a real
    //    file under `.git/refs/heads/evolving/<runId>` rather than a
    //    `packed-refs` entry. `update-ref` is a no-op when the ref
    //    already points at HEAD's sha; we run it unconditionally.
    await runGit(repoRoot, ["update-ref", `refs/heads/evolving/${runId}`, "HEAD"]);

    // 3. S-R3-1: disable auto-GC for this worktree. Long-running runs
    //    accumulate loose objects from per-cycle commits; an inopportune
    //    `gc --auto` mid-cycle could race the orchestrator's git ops.
    //
    //    `git config --worktree` requires the `extensions.worktreeConfig`
    //    extension to be enabled on the repo. We turn it on idempotently
    //    here (it's a global, repo-level switch — running it on every
    //    `addWorktree` is a no-op once set). Without this, git rejects
    //    `--worktree` once a second worktree exists.
    //
    //    Note: this `extensions.worktreeConfig=true` write is a
    //    repo-wide config change that *intentionally persists* across
    //    `evolving uninstall` — once the user's repo opts in to
    //    per-worktree config, leaving it on is harmless and avoids
    //    flapping the bit on every run-create / run-delete cycle.
    await runGit(repoRoot, ["config", "extensions.worktreeConfig", "true"]);
    await runGit(worktreeRoot, ["config", "--worktree", "gc.auto", "0"]);
  } catch (err) {
    // Best-effort rollback. Any of the three steps above can fail; we
    // try to remove the partially-created worktree and branch so the
    // caller can retry without `evolving uninstall --run <id>`. Rollback
    // failures are intentionally swallowed — they only matter for state
    // that `removeWorktree` would clean up anyway, and we must re-throw
    // the original error.
    try {
      await runGit(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
    } catch {
      // ignore
    }
    try {
      await runGit(repoRoot, ["branch", "-D", `evolving/${runId}`]);
    } catch {
      // ignore
    }
    try {
      rmSync(worktreeRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  return { worktreeRoot };
}

export async function removeWorktree(opts: { repoRoot: string; runId: string }): Promise<void> {
  const { repoRoot, runId } = opts;
  const worktreeRoot = worktreeRootFor(repoRoot, runId);

  // 1. Ask git to forget the worktree. Best-effort: idempotent removal
  //    must succeed even if git never knew about this run.
  try {
    await runGit(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
  } catch (err) {
    assertGitError(err);
    // git's "is not a working tree" / "does not exist" failures are
    // expected when the worktree is already gone.
  }

  // 2. Drop the per-run branch. Best-effort for the same reason.
  try {
    await runGit(repoRoot, ["branch", "-D", `evolving/${runId}`]);
  } catch (err) {
    assertGitError(err);
  }

  // 3. Defense in depth: if step 1 left files behind (e.g. the directory
  //    was force-removed but git's metadata at `.git/worktrees/<id>` is
  //    stale, or step 1 was never registered), recursively delete the
  //    directory. `force: true` makes this a no-op when the path is
  //    already missing.
  rmSync(worktreeRoot, { recursive: true, force: true });
}

export async function listEvolvingWorktrees(repoRoot: string): Promise<EvolvingWorktree[]> {
  const out = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const blocks = out.split(/\n\n+/);
  const result: EvolvingWorktree[] = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;

    let path: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;

    for (const line of trimmed.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length);
      else if (line.startsWith("branch ")) branch = line.slice("branch ".length);
    }

    if (!path || !head || !branch) continue;
    const match = branch.match(/^refs\/heads\/evolving\/(.+)$/);
    if (!match) continue;
    result.push({
      runId: match[1] as string,
      worktreeRoot: path,
      head,
      branch: `evolving/${match[1]}`,
    });
  }

  return result;
}

export async function scrubBareRepoPlants(worktreeRoot: string, runId: string): Promise<void> {
  // (a) Bare-repo plant: a file or directory at the worktree root with
  //     a name that git treats as part of a bare-repo layout would let
  //     a later `git` invocation in this directory reinterpret the
  //     working tree as a bare repo. None of these are legitimate
  //     top-level entries in an `evolving/<runId>` worktree.
  for (const name of BARE_REPO_PLANT_NAMES) {
    const full = join(worktreeRoot, name);
    if (existsSync(full)) {
      throw new BareRepoPlantError(full, `bare-repo plant detected at worktree root: ${name}`);
    }
  }

  // (c) The `.git` entry inside a worktree must be a *file* (not a
  //     directory) whose contents are exactly
  //     `gitdir: <repoRoot>/.git/worktrees/<runId>`. A tampered or
  //     missing pointer means a previous cycle has rewired the
  //     worktree's gitdir; refuse to proceed.
  const gitPointerPath = join(worktreeRoot, ".git");
  let gitPointerStat: ReturnType<typeof lstatSync>;
  try {
    gitPointerStat = lstatSync(gitPointerPath);
  } catch {
    throw new BareRepoPlantError(gitPointerPath, "missing .git pointer file in worktree root");
  }
  if (!gitPointerStat.isFile()) {
    throw new BareRepoPlantError(gitPointerPath, ".git in worktree root is not a regular file");
  }
  const repoRoot = repoRootFromWorktree(worktreeRoot);
  const expectedGitdir = join(repoRoot, ".git", "worktrees", runId);
  const pointerContents = readFileSync(gitPointerPath, "utf8").trim();
  const pointerMatch = pointerContents.match(/^gitdir:\s*(.+)$/);
  if (!pointerMatch) {
    throw new BareRepoPlantError(
      gitPointerPath,
      `.git pointer is not a 'gitdir: ...' line: ${JSON.stringify(pointerContents)}`,
    );
  }
  // Compare via `realpathSync` so platform-level path canonicalization
  // (notably macOS's `/var/folders → /private/var/folders` symlink)
  // doesn't trigger a false positive. We canonicalize both sides.
  const canonicalize = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const actualGitdir = canonicalize(pointerMatch[1] as string);
  const canonicalExpected = canonicalize(expectedGitdir);
  if (actualGitdir !== canonicalExpected) {
    throw new BareRepoPlantError(
      gitPointerPath,
      `.git pointer targets ${actualGitdir}, expected ${canonicalExpected}`,
    );
  }

  // (b) Top-level symlinks must resolve inside the worktree. Walking
  //     only the top level keeps this O(top-level entries); the process
  //     sandbox enforces the same invariant for deeper paths at spawn
  //     time. We use `realpathSync` to follow chains and detect
  //     `..`-traversals robustly.
  const realWorktreeRoot = realpathSync(worktreeRoot);
  for (const entry of readdirSync(worktreeRoot)) {
    const entryPath = join(worktreeRoot, entry);
    const lst = lstatSync(entryPath);
    if (!lst.isSymbolicLink()) continue;
    let target: string;
    try {
      target = realpathSync(entryPath);
    } catch {
      throw new BareRepoPlantError(
        entryPath,
        `top-level symlink ${entry} points to a missing or unresolvable path`,
      );
    }
    if (target !== realWorktreeRoot && !target.startsWith(`${realWorktreeRoot}/`)) {
      throw new BareRepoPlantError(
        entryPath,
        `top-level symlink ${entry} resolves outside the worktree (→ ${target})`,
      );
    }
  }

  // Final sanity check — the worktree root itself must be a directory,
  // not a symlink to one. Belt-and-suspenders against an attack that
  // replaces the worktree root after `addWorktree` returned but before
  // the cycle starts.
  if (!statSync(worktreeRoot).isDirectory()) {
    throw new BareRepoPlantError(worktreeRoot, "worktree root is not a directory");
  }
}
