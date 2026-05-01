/**
 * `evolving history` — read-only view of the cycle log per spec §12.
 *
 * Loads the log via the shared `loadHistory` reader, surfaces a malformed-line
 * count if any, and prints the renderer's output. No git, no lockfile, no
 * config: history is independent of the rest of the orchestrator.
 *
 * Resolves `--run`/`--label` to a per-run state tree and reads from the
 * run-keyed `paths.logFile` (spec §11).
 */

import { loadHistory } from "../persistence/load-history.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { renderHistory } from "./render-history.js";

export interface HistoryCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
  all?: boolean;
  since?: number;
}

export interface HistoryCommandIO {
  print: (line: string) => void;
}

export type HistoryCommandExit =
  | { kind: "ok" }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

export async function historyCommand(
  opts: HistoryCommandOptions,
  io: HistoryCommandIO,
): Promise<HistoryCommandExit> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });
  if (result.kind === "ambiguous") {
    const lines = result.runs.map((r) => (r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`));
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: result.runs };
  }
  if (result.kind === "not-found") {
    return { kind: "run-not-found", reason: result.reason };
  }
  const logPath = resolveRunPaths(opts.cwd, result.run.runId).logFile;

  const loaded = await loadHistory(logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`history: skipped ${loaded.malformedSkipped} malformed line(s)`);
  }

  const rendered = renderHistory(loaded.entries, { all: opts.all, since: opts.since });
  io.print(rendered);
  return { kind: "ok" };
}
