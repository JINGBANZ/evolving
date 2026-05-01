/**
 * `evolving history` — read-only view of the cycle log per spec §12.
 *
 * Loads the log via the shared `loadHistory` reader, surfaces a malformed-line
 * count if any, and prints the renderer's output. No git, no lockfile, no
 * config: history is independent of the rest of the orchestrator.
 *
 * Resolves `--run`/`--label` to a per-run state tree and reads from the
 * run-keyed `paths.logFile` (spec §11). Falls back to the legacy `--tag`
 * layout for projects that never `evolving init`-ed under the worktree-
 * sandbox model — Task 33 deletes the legacy path.
 */

import { loadHistory } from "../persistence/load-history.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import { renderHistory } from "./render-history.js";

export interface HistoryCommandOptions {
  cwd: string;
  /**
   * Legacy selector. When `--run`/`--label` are absent and `--tag` is
   * present, the command operates on the legacy `.evolving/<tag>/` layout
   * (see {@link resolveTagPaths}). Task 33 removes this entirely.
   */
  tag?: string;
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
  const wantsRunPath = opts.run !== undefined || opts.label !== undefined;
  const wantsLegacyTag = !wantsRunPath && opts.tag !== undefined;

  let logPath: string;
  if (wantsLegacyTag) {
    logPath = resolveTagPaths(opts.cwd, opts.tag ?? DEFAULT_TAG).logPath;
  } else {
    const result = await resolveRun({
      userRepoRoot: opts.cwd,
      runId: opts.run,
      label: opts.label,
    });
    if (result.kind === "ok") {
      logPath = resolveRunPaths(opts.cwd, result.run.runId).logFile;
    } else if (result.kind === "ambiguous") {
      const lines = result.runs.map((r) =>
        r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`,
      );
      const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
      io.print(reason);
      return { kind: "run-ambiguous", reason, runs: result.runs };
    } else {
      // not-found. With no selector, fall back to legacy main for projects
      // that haven't migrated to worktree runs. With an explicit selector,
      // surface the not-found error.
      if (!wantsRunPath) {
        logPath = resolveTagPaths(opts.cwd, DEFAULT_TAG).logPath;
      } else {
        return { kind: "run-not-found", reason: result.reason };
      }
    }
  }

  const loaded = await loadHistory(logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`history: skipped ${loaded.malformedSkipped} malformed line(s)`);
  }

  const rendered = renderHistory(loaded.entries, { all: opts.all, since: opts.since });
  io.print(rendered);
  return { kind: "ok" };
}
