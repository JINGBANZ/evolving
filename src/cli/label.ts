/**
 * `evolving label <runId> <name>` — assigns or clears the human-readable
 * alias stored at `.evolving/runs/<runId>/label`. Per spec §5.2, labels let
 * users select runs by `--label <name>` instead of the opaque runId.
 *
 * Pass an empty (or whitespace-only) `name` to clear the existing label.
 * Labels are unique across runs: setting a name another run already holds
 * returns `label-conflict`. Self-overwrite (re-setting the same run's
 * label, or replacing it with a new value) is always allowed.
 *
 * The single-line file format means newline characters in the label would
 * corrupt downstream readers, so they are rejected up-front.
 */

import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { listRuns, type RunRecord } from "../persistence/run-registry.js";

export interface LabelCommandOptions {
  cwd: string;
  runId: string;
  name: string;
}

export interface LabelCommandIO {
  print: (line: string) => void;
}

export type LabelCommandExit =
  | { kind: "ok"; runId: string; cleared: boolean }
  | { kind: "run-not-found"; reason: string }
  | { kind: "label-conflict"; reason: string; heldBy: RunRecord }
  | { kind: "invalid-label"; reason: string };

export async function labelCommand(
  opts: LabelCommandOptions,
  io: LabelCommandIO,
): Promise<LabelCommandExit> {
  const trimmed = opts.name.trim();

  if (trimmed !== "" && /[\n\r]/.test(trimmed)) {
    return {
      kind: "invalid-label",
      reason: `label must not contain a newline character`,
    };
  }

  const runs = await listRuns(opts.cwd);
  const target = runs.find((r) => r.runId === opts.runId);
  if (!target) {
    return { kind: "run-not-found", reason: `no run with runId=${opts.runId}` };
  }

  const paths = resolveRunPaths(opts.cwd, opts.runId);

  if (trimmed === "") {
    if (existsSync(paths.labelFile)) unlinkSync(paths.labelFile);
    io.print(`cleared label for run ${opts.runId}`);
    return { kind: "ok", runId: opts.runId, cleared: true };
  }

  const conflict = runs.find((r) => r.label === trimmed && r.runId !== opts.runId);
  if (conflict) {
    return {
      kind: "label-conflict",
      reason: `label '${trimmed}' is already held by run ${conflict.runId}`,
      heldBy: conflict,
    };
  }

  writeFileSync(paths.labelFile, `${trimmed}\n`);
  io.print(`labeled run ${opts.runId} as '${trimmed}'`);
  return { kind: "ok", runId: opts.runId, cleared: false };
}
