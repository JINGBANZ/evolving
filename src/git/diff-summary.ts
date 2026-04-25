import { spawn } from "node:child_process";
import type { GitDiffFile, GitDiffSummary } from "../diff-classifier/index.js";
import { isTestFile } from "../diff-classifier/is-test-file.js";

export interface GetGitDiffSummaryOptions {
  cwd: string;
  ref: string;
  testFilePatterns: readonly string[];
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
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

function parseNumstat(out: string): Map<string, { added: number; removed: number }> {
  const map = new Map<string, { added: number; removed: number }>();
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [aStr, rStr, ...pathParts] = parts;
    const path = pathParts.join("\t");
    const added = aStr === "-" ? 0 : Number.parseInt(aStr ?? "0", 10);
    const removed = rStr === "-" ? 0 : Number.parseInt(rStr ?? "0", 10);
    map.set(path, {
      added: Number.isFinite(added) ? added : 0,
      removed: Number.isFinite(removed) ? removed : 0,
    });
  }
  return map;
}

function parseNameStatus(out: string): Array<{ status: GitDiffFile["status"]; path: string }> {
  const entries: Array<{ status: GitDiffFile["status"]; path: string }> = [];
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    if (code.startsWith("A")) entries.push({ status: "added", path: parts[1] ?? "" });
    else if (code.startsWith("M")) entries.push({ status: "modified", path: parts[1] ?? "" });
    else if (code.startsWith("D")) entries.push({ status: "deleted", path: parts[1] ?? "" });
    else if (code.startsWith("R"))
      entries.push({ status: "renamed", path: parts[2] ?? parts[1] ?? "" });
    else if (code.startsWith("C"))
      entries.push({ status: "renamed", path: parts[2] ?? parts[1] ?? "" });
    // Other codes (T, U, X) are rare — skip rather than guess.
  }
  return entries;
}

function splitAddedRemoved(diff: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

export async function getGitDiffSummary(
  options: GetGitDiffSummaryOptions,
): Promise<GitDiffSummary> {
  const { cwd, ref, testFilePatterns } = options;

  const [numstatOut, nameStatusOut] = await Promise.all([
    runGit(cwd, ["diff", "--numstat", "-M", `${ref}..HEAD`]),
    runGit(cwd, ["diff", "--name-status", "-M", `${ref}..HEAD`]),
  ]);

  const numstat = parseNumstat(numstatOut);
  const nameStatus = parseNameStatus(nameStatusOut);

  const files: GitDiffFile[] = [];
  for (const entry of nameStatus) {
    const counts = numstat.get(entry.path) ?? { added: 0, removed: 0 };
    const isTest = isTestFile(entry.path, testFilePatterns);
    let addedLines: string[] = [];
    let removedLines: string[] = [];

    if (isTest && entry.status !== "deleted") {
      const diff = await runGit(cwd, ["diff", `${ref}..HEAD`, "--", entry.path]);
      const split = splitAddedRemoved(diff);
      addedLines = split.added;
      removedLines = split.removed;
    }

    files.push({
      path: entry.path,
      status: entry.status,
      linesAdded: counts.added,
      linesRemoved: counts.removed,
      addedLines,
      removedLines,
    });
  }

  return { files };
}
