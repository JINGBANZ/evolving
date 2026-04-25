import { spawn } from "node:child_process";
import type { GitDiffFile, GitDiffSummary } from "../diff-classifier/index.js";
import { isTestFile } from "../diff-classifier/is-test-file.js";

export interface GetGitDiffSummaryOptions {
  cwd: string;
  ref: string;
  testFilePatterns: readonly string[];
}

// `--no-optional-locks` keeps these read-only diff calls from acquiring locks
// that could deadlock with a concurrent `git` operation in the same repo
// (e.g. user-initiated commit/pull while the orchestrator is mid-cycle).
const SAFE_FLAGS = ["--no-optional-locks"];

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...SAFE_FLAGS, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args.join(" ")} exited ${code}: ${stderr}`));
    });
  });
}

interface NumstatRow {
  path: string;
  linesAdded: number;
  linesRemoved: number;
}

// With `-M`, git encodes renames in the path field as either
//   "old.ts => new.ts"             (top-level rename)
//   "pkg/{old.ts => new.ts}"       (rename inside a directory)
//   "src/{a => b}/util.ts"         (rename of an intermediate directory)
// We always want the post-rename path so the consumer sees the file at
// where it actually lives in HEAD.
export function normalizeRenamePath(path: string): string {
  const brace = path.match(/^(.*)\{(.*?) => (.*?)\}(.*)$/);
  if (brace) {
    const [, prefix = "", , newName = "", suffix = ""] = brace;
    return `${prefix}${newName}${suffix}`.replace(/\/\//g, "/");
  }
  const arrow = path.split(" => ");
  return arrow.length === 2 ? (arrow[1] ?? path) : path;
}

function parseNumstat(out: string): NumstatRow[] {
  const rows: NumstatRow[] = [];
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [aStr, rStr, ...pathParts] = parts;
    const path = normalizeRenamePath(pathParts.join("\t"));
    const isBinary = aStr === "-" || rStr === "-";
    const linesAdded = isBinary ? 0 : Number.parseInt(aStr, 10);
    const linesRemoved = isBinary ? 0 : Number.parseInt(rStr, 10);
    rows.push({
      path,
      linesAdded: Number.isFinite(linesAdded) ? linesAdded : 0,
      linesRemoved: Number.isFinite(linesRemoved) ? linesRemoved : 0,
    });
  }
  return rows;
}

function parseDeletedSet(out: string): Set<string> {
  const set = new Set<string>();
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (line) set.add(line);
  }
  return set;
}

function splitAddedRemoved(diff: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    // `'' +` forces a flat string allocation. V8's `split()` returns sliced
    // strings that retain the parent buffer in memory; flattening here means
    // the orchestrator can hold these arrays for the rest of the cycle without
    // pinning the (potentially large) raw diff text.
    if (line.startsWith("+")) added.push(`${line.slice(1)}`);
    else if (line.startsWith("-")) removed.push(`${line.slice(1)}`);
  }
  return { added, removed };
}

export async function getGitDiffSummary(
  options: GetGitDiffSummaryOptions,
): Promise<GitDiffSummary> {
  const { cwd, ref, testFilePatterns } = options;
  const range = `${ref}..HEAD`;

  // Numstat gives us every changed path with line counts (incl. deletes).
  // `--diff-filter=D --name-only` with `-M` gives us the set of fully-deleted
  // paths (renames are R, not D, so they don't appear here). Together: every
  // file we care about, plus a clean deleted/not-deleted bit. No need to
  // distinguish A/M/R — the classifier only consumes deletion.
  const [numstatOut, deletedOut] = await Promise.all([
    runGit(cwd, ["diff", "--numstat", "-M", range]),
    runGit(cwd, ["diff", "--diff-filter=D", "--name-only", "-M", range]),
  ]);

  const numstat = parseNumstat(numstatOut);
  const deletedPaths = parseDeletedSet(deletedOut);

  const files: GitDiffFile[] = [];
  for (const row of numstat) {
    const wasDeleted = deletedPaths.has(row.path);
    const isTest = isTestFile(row.path, testFilePatterns);
    let addedLines: string[] = [];
    let removedLines: string[] = [];

    if (isTest && !wasDeleted) {
      const diff = await runGit(cwd, ["diff", range, "--", row.path]);
      const split = splitAddedRemoved(diff);
      addedLines = split.added;
      removedLines = split.removed;
    }

    files.push({
      path: row.path,
      wasDeleted,
      linesAdded: row.linesAdded,
      linesRemoved: row.linesRemoved,
      addedLines,
      removedLines,
    });
  }

  return { files };
}
