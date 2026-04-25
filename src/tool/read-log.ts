/**
 * `readLog` — Retrospector-only tool. Reads `evolving.log.jsonl`, parses
 * each line as a `CycleEntry`, applies the optional status filter, sorts
 * most-recent-first, and returns up to `limit` entries serialized as JSON
 * in `ToolResult.data`.
 *
 * A dedicated tool — not just `readFile` on the log — so the window-size
 * cap is enforced **inside the tool**, not by prompt. The factory takes
 * `maxWindowSize` from `config.retrospect.windowSize`; the agent's `limit`
 * is clamped to that ceiling regardless of what it asks for.
 *
 * Malformed or schema-failing lines are skipped (with an in-tool count
 * surfaced in the response header) rather than crashing the read. The log
 * is append-only and may be touched by future versions of the writer; a
 * single bad entry should not blind the Retrospector to the rest.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { type CycleEntry, cycleEntry } from "../schema/log-entry.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  limit: z.number().int().min(1),
  status: z.enum(["keep", "discard", "crash", "idle"]).optional(),
});

type ReadLogInput = z.infer<typeof inputSchema>;

export interface ReadLogOptions {
  /** Absolute path to the JSONL log file. */
  logPath: string;
  /** Hard ceiling on `limit` — agents cannot widen the window via prompt. */
  maxWindowSize: number;
}

export function createReadLog(options: ReadLogOptions): Tool<ReadLogInput> {
  const { logPath, maxWindowSize } = options;

  return {
    name: "readLog",
    description: `Read the cycle log, most recent first. \`limit\` is capped at the configured window size (${maxWindowSize}). Optional \`status\` filter narrows to one outcome type. Returns a JSON array of CycleEntry objects in \`data\`.`,
    inputSchema,
    async execute(input): Promise<ToolResult> {
      const effectiveLimit = Math.min(input.limit, maxWindowSize);

      let raw: string;
      try {
        raw = await readFile(logPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // No log yet — first-run case before any cycle has appended.
          return {
            data: `// 0 entries (log file does not exist yet)\n[]`,
            isError: false,
          };
        }
        return { data: errorMessage(err), isError: true };
      }

      const { entries, malformed } = parseJsonl(raw);
      const filtered = input.status ? entries.filter((e) => e.status === input.status) : entries;
      // JSONL is append-only chronological; reverse for most-recent-first.
      const reversed = filtered.slice().reverse();
      const sliced = reversed.slice(0, effectiveLimit);

      const headerParts = [
        `${sliced.length} of ${filtered.length} entries`,
        input.status ? `status='${input.status}'` : null,
        input.limit > maxWindowSize ? `limit clamped to ${maxWindowSize}` : null,
        malformed > 0 ? `${malformed} malformed line${malformed === 1 ? "" : "s"} skipped` : null,
      ].filter((s): s is string => s !== null);

      const header = `// ${headerParts.join(" · ")}`;
      const body = JSON.stringify(sliced);
      return { data: applyHardBackstop(`${header}\n${body}`), isError: false };
    },
  };
}

function parseJsonl(raw: string): { entries: CycleEntry[]; malformed: number } {
  const entries: CycleEntry[] = [];
  let malformed = 0;
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    const result = cycleEntry.safeParse(parsed);
    if (result.success) entries.push(result.data);
    else malformed++;
  }
  return { entries, malformed };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
