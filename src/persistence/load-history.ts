/**
 * Reader counterpart to `appendCycleEntry`. Loads every well-formed
 * entry from `evolving.log.jsonl`, skipping malformed lines. The
 * orchestrator calls this between cycles to refresh the history slice
 * the Scout's preamble summarizes.
 *
 * Malformed lines are skipped rather than fatal: a partially-corrupt
 * log shouldn't halt all future cycles. The skip count is returned so
 * the caller can surface "ignored N malformed lines" in a startup log.
 *
 * Missing file is **not** an error — it's the first-run case (a freshly
 * provisioned run with no cycles yet). Returns an empty list with
 * `malformedSkipped: 0`.
 */

import { readFile } from "node:fs/promises";
import { type CycleEntry, cycleEntry } from "../schema/log-entry.js";
import { errnoCode } from "../util/errno-code.js";

export interface LoadHistoryResult {
  entries: CycleEntry[];
  malformedSkipped: number;
}

export async function loadHistory(logPath: string): Promise<LoadHistoryResult> {
  let raw: string;
  try {
    raw = await readFile(logPath, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return { entries: [], malformedSkipped: 0 };
    }
    throw err;
  }

  const entries: CycleEntry[] = [];
  let malformedSkipped = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedSkipped++;
      continue;
    }
    const r = cycleEntry.safeParse(parsed);
    if (r.success) {
      entries.push(r.data);
    } else {
      malformedSkipped++;
    }
  }
  return { entries, malformedSkipped };
}
