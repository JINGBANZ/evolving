/**
 * `evolving merge` — interactive merge of `evolving/<runId>` into the
 * user's main branch. From
 * [architecture.md §9](../../wiki/architecture.md#9-cli-interface--onboarding):
 *
 *   "shows the diff, asks for confirmation, and performs the merge.
 *    The orchestrator never touches the user's main branch on its own
 *    — if it advances while evolving is running, the human reconciles
 *    manually."
 *
 * Strategy decisions:
 *   - The target branch defaults to `main` and can be overridden with
 *     `--into <branch>`.
 *   - Source resolution mirrors `run`/`history`/`retrospect`:
 *     `--run <runId>` and `--label <name>` select a per-run branch
 *     `evolving/<runId>`. With no selector and at least one run, we
 *     auto-resolve a single run; ambiguous → exit; not-found → exit.
 *   - Pre-flight verifies the target and the evolving source branch
 *     both exist, and that the working tree is clean. A dirty tree
 *     aborts before any branch switch happens.
 *   - We delegate the actual merge to `git merge` and leave conflicts
 *     for the human — no auto-resolution, no `--abort` on failure.
 *     A conflicted state on `main` is the user's signal to resolve.
 */

import { createInterface } from "node:readline/promises";
import { assertGitError } from "../git/assert-git-error.js";
import { getCurrentBranch } from "../git/branch.js";
import { GitError, runGit } from "../git/run-git.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";

export interface MergeCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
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
  /** `git merge` failed. Inspect `unmergedPaths` to distinguish a real
   *  conflict (true) from another failure mode like a hook rejection (false). */
  | { kind: "merge-failed"; reason: string; unmergedPaths: boolean }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

/**
 * Resolution table for `--run` / `--label` / no-selector mirrors `run.ts`:
 *
 *   --run <id>     → resolveRun({runId})  ─→ ok | not-found | ambiguous
 *   --label <name> → resolveRun({label})  ─→ ok | not-found | ambiguous
 *   (none)         → resolveRun({})       ─→ ok        : auto-resolve sole run
 *                                            not-found : run-not-found exit
 *                                            ambiguous : ambiguous exit
 */
interface Source {
  runId: string;
  label?: string;
  branch: string;
}

async function resolveSource(
  opts: MergeCommandOptions,
): Promise<
  | { kind: "ok"; source: Source }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });

  if (result.kind === "ok") {
    const source: Source = {
      runId: result.run.runId,
      branch: `evolving/${result.run.runId}`,
    };
    if (result.run.label !== undefined) source.label = result.run.label;
    return { kind: "ok", source };
  }
  if (result.kind === "ambiguous") {
    return { kind: "ambiguous", runs: result.runs };
  }
  return { kind: "not-found", reason: result.reason };
}

export async function mergeCommand(
  opts: MergeCommandOptions,
  io: MergeCommandIO,
): Promise<MergeCommandExit> {
  // Selector resolution. Errors short-circuit before any branch / index
  // mutation.
  const sourceResult = await resolveSource(opts);
  if (sourceResult.kind === "not-found") {
    io.print(`merge aborted: ${sourceResult.reason}`);
    return { kind: "run-not-found", reason: sourceResult.reason };
  }
  if (sourceResult.kind === "ambiguous") {
    const lines = sourceResult.runs.map((r) =>
      r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`,
    );
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: sourceResult.runs };
  }

  const source = sourceResult.source;
  const sourceBranch = source.branch;
  const target = opts.into ?? "main";
  const confirm = opts.confirm ?? defaultConfirm;

  // Pre-flight: source branch exists.
  if (!(await branchExists(opts.cwd, sourceBranch))) {
    const reason = `source branch '${sourceBranch}' does not exist`;
    io.print(`merge aborted: ${reason}`);
    return { kind: "branch-error", reason };
  }
  // Pre-flight: target branch exists.
  if (!(await branchExists(opts.cwd, target))) {
    const reason = `target branch '${target}' does not exist`;
    io.print(`merge aborted: ${reason}`);
    return { kind: "branch-error", reason };
  }
  // Pre-flight: detached HEAD is treated like a branch problem — the user
  // isn't on any branch, so they should resolve their own state before we
  // start touching refs.
  try {
    await getCurrentBranch(opts.cwd);
  } catch {
    const reason = "HEAD is detached — checkout a branch before merging";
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

  // Show summary: what's being merged. The summary calls run on whatever the
  // user's history happens to be — wrap defensively so an unreachable range
  // (e.g. a brand-new repo) renders an empty summary instead of crashing the
  // command.
  const sourceDescription =
    source.label !== undefined
      ? `${sourceBranch} (run ${source.runId}, label ${source.label})`
      : `${sourceBranch} (run ${source.runId})`;
  io.print(`Merging ${sourceDescription} into ${target}.`);

  const diffStat = await safeSummary(opts.cwd, [
    "diff",
    "--shortstat",
    `${target}..${sourceBranch}`,
  ]);
  const log = await safeSummary(opts.cwd, ["log", "--oneline", `${target}..${sourceBranch}`]);
  if (log.trim().length === 0) {
    io.print("Already up to date — nothing to merge.");
    return { kind: "ok" };
  }
  io.print("");
  io.print("Commits to merge:");
  for (const line of log.trim().split("\n")) io.print(`  ${line}`);
  if (diffStat.trim().length > 0) {
    io.print("");
    io.print(`Diff: ${diffStat.trim()}`);
  }

  io.print("");
  const proceed = await confirm();
  if (!proceed) {
    io.print("Merge aborted by user.");
    return { kind: "aborted" };
  }

  // Switch to the target branch then merge. Both branches were verified to
  // exist and the tree was verified clean in pre-flight. If `git merge` exits
  // non-zero we probe the index for unmerged paths so the user-visible
  // message matches the actual failure mode (real conflict vs. hook /
  // signing rejection — exit-code alone is unreliable for this).
  await runGit(opts.cwd, ["checkout", target]);
  try {
    await runGit(opts.cwd, ["merge", "--no-edit", sourceBranch]);
  } catch (err) {
    assertGitError(err);
    const unmergedPaths = await hasUnmergedPaths(opts.cwd);
    if (unmergedPaths) {
      io.print(`Merge conflict — resolve files then \`git commit\`. ${err.message}`);
    } else {
      io.print(`Merge failed without conflicts (e.g. hook or signing rejection): ${err.message}`);
    }
    return { kind: "merge-failed", reason: err.message, unmergedPaths };
  }

  io.print(`Merge complete: ${sourceBranch} → ${target}.`);
  return { kind: "ok" };
}

async function hasUnmergedPaths(cwd: string): Promise<boolean> {
  // `git ls-files -u` lists every path with stage > 0 — exactly the unmerged
  // ones. Empty output ⇒ no conflict.
  const out = await runGit(cwd, ["ls-files", "-u"]);
  return out.trim().length > 0;
}

async function safeSummary(cwd: string, args: readonly string[]): Promise<string> {
  try {
    return await runGit(cwd, args);
  } catch (err) {
    if (err instanceof GitError) return "";
    throw err;
  }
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
