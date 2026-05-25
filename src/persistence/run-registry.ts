/**
 * Run registry — discovers per-run state by enumerating
 * `<userRepoRoot>/.evolving/runs/<runId>/` on disk. There is no JSON
 * registry file: each run dir IS the record. See `wiki/specification.md`
 * §11 for the on-disk layout.
 *
 * `RunRecord` is the minimal shape consumers in Section 4+ need to dispatch
 * a CLI subcommand against a specific run (id, optional label, and the run
 * directory itself for callers that want to read further artefacts). Once
 * `src/persistence/run-paths.ts` (Task 13) lands on the integration branch,
 * downstream code resolves the full `RunPaths` from `runId` directly via
 * `resolveRunPaths()` — no need to stuff every path into the record here.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../util/errno-code.js";

export interface RunRecord {
  runId: string;
  /** Present iff the run-dir contains a non-empty `label` file. */
  label?: string;
  /** Absolute path to `<userRepoRoot>/.evolving/runs/<runId>/`. */
  runDir: string;
}

export type ResolveResult =
  | { kind: "ok"; run: RunRecord }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: RunRecord[] };

function runsRoot(userRepoRoot: string): string {
  return join(userRepoRoot, ".evolving", "runs");
}

async function readLabel(runDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(runDir, "label"), "utf8");
    const trimmed = raw.trim();
    return trimmed === "" ? undefined : trimmed;
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return undefined;
    throw err;
  }
}

export async function listRuns(userRepoRoot: string): Promise<RunRecord[]> {
  const root = runsRoot(userRepoRoot);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return [];
    throw err;
  }

  const runs: RunRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = join(root, entry.name);
    const label = await readLabel(runDir);
    const record: RunRecord = { runId: entry.name, runDir };
    if (label !== undefined) record.label = label;
    runs.push(record);
  }
  return runs;
}

export async function findRunByLabel(
  userRepoRoot: string,
  label: string,
): Promise<RunRecord | null> {
  const runs = await listRuns(userRepoRoot);
  return runs.find((r) => r.label === label) ?? null;
}

/**
 * Resolve a single run from optional selectors. Behavior:
 *   - Both `runId` and `label` provided → not-found ("only one"); the two
 *     selectors are mutually exclusive (simplest precise rule).
 *   - `runId` only → exact match by id, else not-found.
 *   - `label` only → exact match by label, else not-found.
 *   - Neither selector and exactly one run exists → auto-resolves to it.
 *   - Neither selector and zero runs → not-found ("no runs").
 *   - Neither selector and 2+ runs → ambiguous (returns all runs).
 */
export async function resolveRun(args: {
  userRepoRoot: string;
  runId?: string;
  label?: string;
}): Promise<ResolveResult> {
  const { userRepoRoot, runId, label } = args;

  if (runId !== undefined && label !== undefined) {
    return {
      kind: "not-found",
      reason: "specify only one of runId or label",
    };
  }

  if (runId !== undefined) {
    const runs = await listRuns(userRepoRoot);
    const match = runs.find((r) => r.runId === runId);
    if (match) return { kind: "ok", run: match };
    return { kind: "not-found", reason: `no run with runId=${runId}` };
  }

  if (label !== undefined) {
    const match = await findRunByLabel(userRepoRoot, label);
    if (match) return { kind: "ok", run: match };
    return { kind: "not-found", reason: `no run with label=${label}` };
  }

  const runs = await listRuns(userRepoRoot);
  if (runs.length === 1 && runs[0]) return { kind: "ok", run: runs[0] };
  if (runs.length === 0) return { kind: "not-found", reason: "no runs" };
  return { kind: "ambiguous", runs };
}
