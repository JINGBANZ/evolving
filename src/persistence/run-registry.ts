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
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../util/errors.js";

export interface RunRecord {
  runId: string;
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
    runs.push({ runId: entry.name, runDir });
  }
  return runs;
}

/**
 * Resolve a single run from an optional `runId` selector. Behavior:
 *   - `runId` provided → exact match by id, else not-found.
 *   - No selector and exactly one run exists → auto-resolves to it.
 *   - No selector and zero runs → not-found ("no runs").
 *   - No selector and 2+ runs → ambiguous (returns all runs).
 */
export async function resolveRun(args: {
  userRepoRoot: string;
  runId?: string;
}): Promise<ResolveResult> {
  const { userRepoRoot, runId } = args;

  if (runId !== undefined) {
    const runs = await listRuns(userRepoRoot);
    const match = runs.find((r) => r.runId === runId);
    if (match) return { kind: "ok", run: match };
    return { kind: "not-found", reason: `no run with runId=${runId}` };
  }

  const runs = await listRuns(userRepoRoot);
  if (runs.length === 1 && runs[0]) return { kind: "ok", run: runs[0] };
  if (runs.length === 0) return { kind: "not-found", reason: "no runs" };
  return { kind: "ambiguous", runs };
}
