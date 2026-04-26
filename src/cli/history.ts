/**
 * `evolving history` — read-only view of `evolving.log.jsonl` per spec §12.
 *
 * Loads the log via the shared `loadHistory` reader, surfaces a malformed-line
 * count if any, and prints the renderer's output. No git, no lockfile, no
 * config: history is independent of the rest of the orchestrator.
 */

import { loadHistory } from "../persistence/load-history.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import { renderHistory } from "./render-history.js";

export interface HistoryCommandOptions {
  cwd: string;
  tag?: string;
  all?: boolean;
  since?: number;
}

export interface HistoryCommandIO {
  print: (line: string) => void;
}

export type HistoryCommandExit = { kind: "ok" };

export async function historyCommand(
  opts: HistoryCommandOptions,
  io: HistoryCommandIO,
): Promise<HistoryCommandExit> {
  const tag = opts.tag ?? DEFAULT_TAG;
  const paths = resolveTagPaths(opts.cwd, tag);

  const loaded = await loadHistory(paths.logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`history: skipped ${loaded.malformedSkipped} malformed line(s)`);
  }

  const rendered = renderHistory(loaded.entries, { all: opts.all, since: opts.since });
  io.print(rendered);
  return { kind: "ok" };
}
