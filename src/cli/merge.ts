/**
 * `evolving merge` — interactive merge of `evolving/<tag>` into the
 * user's main branch. From [architecture.md §9](../../wiki/architecture.md#9-cli-interface--onboarding):
 *
 *   "shows the diff, asks for confirmation, and performs the merge.
 *    The orchestrator never touches the user's main branch on its own
 *    — if it advances while evolving is running, the human reconciles
 *    manually."
 *
 * Strategy decisions:
 *   - The target branch defaults to `main` and can be overridden with
 *     `--into <branch>`.
 *   - Pre-flight verifies the target and the evolving source branch
 *     both exist, and that the working tree is clean. A dirty tree
 *     aborts before any branch switch happens.
 *   - We delegate the actual merge to `git merge` and leave conflicts
 *     for the human — no auto-resolution, no `--abort` on failure.
 *     A conflicted state on `main` is the user's signal to resolve.
 */

import { createInterface } from "node:readline/promises";
import { GitError, runGit } from "../git/run-git.js";
import { DEFAULT_TAG } from "../persistence/tag-paths.js";

export interface MergeCommandOptions {
  cwd: string;
  /** Source-side tag — `evolving/<tag>` is what gets merged. Default `main`. */
  tag?: string;
  /** Target branch the evolving work merges into. Default `main`. */
  into?: string;
  /**
   * Confirmation prompt seam. Defaults to a real readline question on
   * stdin/stdout; tests inject `() => Promise.resolve(true|false)`.
   */
  confirm?: () => Promise<boolean>;
}

export interface MergeCommandIO {
  print: (line: string) => void;
}

export type MergeCommandExit =
  | { kind: "ok" }
  | { kind: "aborted" }
  | { kind: "branch-error"; reason: string }
  | { kind: "dirty-tree"; reason: string }
  | { kind: "conflict"; reason: string };

export async function mergeCommand(
  opts: MergeCommandOptions,
  io: MergeCommandIO,
): Promise<MergeCommandExit> {
  const tag = opts.tag ?? DEFAULT_TAG;
  const source = `evolving/${tag}`;
  const target = opts.into ?? "main";
  const confirm = opts.confirm ?? defaultConfirm;

  // Pre-flight: source branch exists.
  if (!(await branchExists(opts.cwd, source))) {
    const reason = `source branch '${source}' does not exist`;
    io.print(`merge aborted: ${reason}`);
    return { kind: "branch-error", reason };
  }
  // Pre-flight: target branch exists.
  if (!(await branchExists(opts.cwd, target))) {
    const reason = `target branch '${target}' does not exist`;
    io.print(`merge aborted: ${reason}`);
    return { kind: "branch-error", reason };
  }
  // Pre-flight: working tree clean. (Important — a branch switch with dirty
  // changes would either be blocked by git or carry the changes across, both
  // of which surprise the user.)
  const cleanOut = await runGit(opts.cwd, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (cleanOut.trim().length > 0) {
    const reason = "working tree is dirty — commit or stash before merging";
    io.print(`merge aborted: ${reason}`);
    return { kind: "dirty-tree", reason };
  }

  // Show summary: what's being merged.
  io.print(`Merging ${source} into ${target}.`);

  const diffStat = await runGit(opts.cwd, ["diff", "--shortstat", `${target}..${source}`]);
  const log = await runGit(opts.cwd, ["log", "--oneline", `${target}..${source}`]);
  if (log.trim().length === 0) {
    io.print("Already up to date — no commits on the source ahead of target.");
    // Still try the merge; git will report up-to-date and exit 0.
  } else {
    io.print("");
    io.print("Commits to merge:");
    for (const line of log.trim().split("\n")) io.print(`  ${line}`);
    if (diffStat.trim().length > 0) {
      io.print("");
      io.print(`Diff: ${diffStat.trim()}`);
    }
  }

  io.print("");
  const proceed = await confirm();
  if (!proceed) {
    io.print("Merge aborted by user.");
    return { kind: "aborted" };
  }

  // Switch to the target branch then merge. Both branches were verified to
  // exist and the tree was verified clean in pre-flight, so the only realistic
  // failure mode here is a merge conflict on `git merge`.
  await runGit(opts.cwd, ["checkout", target]);
  try {
    await runGit(opts.cwd, ["merge", "--no-edit", source]);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    const message = err.message;
    io.print(`Merge conflict — resolve files then \`git commit\`. ${message}`);
    return { kind: "conflict", reason: message };
  }

  io.print(`Merge complete: ${source} → ${target}.`);
  return { kind: "ok" };
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Default confirmation prompt — exported so a focused test can invoke it
 * with a stub stdin/stdout instead of the real terminal. Production users
 * never construct this directly; the command supplies it by default.
 */
export async function defaultConfirm(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<boolean> {
  const rl = createInterface({ input, output });
  try {
    const answer = (await rl.question("Proceed with merge? [y/N] ")).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}
