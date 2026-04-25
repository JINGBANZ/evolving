/**
 * Append-only writer for `evolving.log.jsonl`. Each cycle resolution
 * (keep / discard / crash / idle) writes exactly one line. Validates
 * the entry against the Zod schema first — a malformed entry should
 * fail loudly at the orchestrator boundary, never make it onto disk.
 *
 * Concurrency: spec §9 says only one evolving process runs per tag, so
 * we do not need a fsync-based locking dance. `appendFile` opens with
 * `O_APPEND` semantics, so even an unlikely interleaved write would be
 * safely line-atomic for entries under a pipe-buffer's worth of bytes.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type CycleEntry, cycleEntry } from "../schema/log-entry.js";

export async function appendCycleEntry(logPath: string, entry: CycleEntry): Promise<void> {
  const validated = cycleEntry.parse(entry);
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(validated)}\n`, "utf8");
}
