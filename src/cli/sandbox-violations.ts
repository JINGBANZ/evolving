/**
 * `evolving sandbox-violations` — pretty-print the per-cycle ASRT
 * violation log per spec §5.2 / §5.3.
 *
 * Reads `<runPaths.violationsDir>/<cycle>.jsonl`, one append-only file
 * per cycle. Each line is a forward-compatible JSON object; the renderer
 * surfaces the timestamp, syscall command, and deny line in a column
 * table. `--cycle` narrows to one cycle, `--since` to a range; both are
 * AND-ed when given together.
 *
 * The orchestrator-side writer is a separate task (logged under §44
 * "Known drift"). When the violations dir or its files don't exist, the
 * command exits 0 with a friendly "no violations recorded" message —
 * this is the common case in early adoption.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { errnoCode } from "../util/errno-code.js";

export interface SandboxViolationsOptions {
  cwd: string;
  run?: string;
  label?: string;
  /** Show violations only for this cycle number. AND-ed with `since` when both are passed. */
  cycle?: number;
  /** Show violations from cycle >= since. */
  since?: number;
}

export interface SandboxViolationsIO {
  print: (line: string) => void;
}

export type SandboxViolationsExit =
  | { kind: "ok" }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

export interface ViolationRecord {
  cycle: number;
  timestamp: string;
  line: string;
  command?: string;
}

const CYCLE_FILENAME = /^(\d+)\.jsonl$/;

export async function sandboxViolationsCommand(
  opts: SandboxViolationsOptions,
  io: SandboxViolationsIO,
): Promise<SandboxViolationsExit> {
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

  const paths = resolveRunPaths(opts.cwd, result.run.runId);
  const { records, malformedSkipped } = await loadViolations(paths.violationsDir, opts);

  if (malformedSkipped > 0) {
    io.print(`sandbox-violations: skipped ${malformedSkipped} malformed line(s)`);
  }

  io.print(renderViolations(records));
  return { kind: "ok" };
}

async function loadViolations(
  violationsDir: string,
  opts: SandboxViolationsOptions,
): Promise<{ records: ViolationRecord[]; malformedSkipped: number }> {
  let entries: string[];
  try {
    entries = await readdir(violationsDir);
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return { records: [], malformedSkipped: 0 };
    }
    throw err;
  }

  const records: ViolationRecord[] = [];
  let malformedSkipped = 0;
  for (const name of entries) {
    const m = CYCLE_FILENAME.exec(name);
    if (!m?.[1]) continue;
    const cycle = Number(m[1]);
    if (opts.cycle !== undefined && cycle !== opts.cycle) continue;
    if (opts.since !== undefined && cycle < opts.since) continue;

    const raw = await readFile(join(violationsDir, name), "utf8");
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
      const rec = coerceRecord(parsed, cycle);
      if (rec) {
        records.push(rec);
      } else {
        malformedSkipped++;
      }
    }
  }

  records.sort((a, b) => {
    if (a.cycle !== b.cycle) return a.cycle - b.cycle;
    return a.timestamp.localeCompare(b.timestamp);
  });
  return { records, malformedSkipped };
}

function coerceRecord(parsed: unknown, cycle: number): ViolationRecord | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const timestamp = obj.timestamp;
  const line = obj.line;
  if (typeof timestamp !== "string" || typeof line !== "string") return null;
  const rec: ViolationRecord = { cycle, timestamp, line };
  if (typeof obj.command === "string") rec.command = obj.command;
  return rec;
}

const CYCLE_WIDTH = 5;
const TIMESTAMP_WIDTH = 9; // "HH:MM:SS"
const COMMAND_WIDTH = 30;
const DENY_WIDTH = 60;

export function renderViolations(records: readonly ViolationRecord[]): string {
  if (records.length === 0) return "no violations recorded.\n";

  const header =
    `${"Cycle".padStart(CYCLE_WIDTH, " ")}  ` +
    `${"Timestamp".padEnd(TIMESTAMP_WIDTH, " ")}  ` +
    `${"Command".padEnd(COMMAND_WIDTH, " ")}  ` +
    `Deny line`;
  const sep =
    `${"-".repeat(CYCLE_WIDTH)}  ` +
    `${"-".repeat(TIMESTAMP_WIDTH)}  ` +
    `${"-".repeat(COMMAND_WIDTH)}  ` +
    `${"-".repeat(DENY_WIDTH)}`;
  const rows = records.map(renderRow);
  return [header, sep, ...rows].join("\n");
}

function renderRow(r: ViolationRecord): string {
  const cycle = String(r.cycle).padStart(CYCLE_WIDTH, " ");
  const timestamp = formatTimestamp(r.timestamp).padEnd(TIMESTAMP_WIDTH, " ");
  const command = truncate(r.command ?? "—", COMMAND_WIDTH).padEnd(COMMAND_WIDTH, " ");
  const deny = truncate(r.line, DENY_WIDTH);
  return `${cycle}  ${timestamp}  ${command}  ${deny}`;
}

function formatTimestamp(s: string): string {
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return s;
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function truncate(s: string, width: number): string {
  if (s.length <= width) return s;
  return `${s.slice(0, Math.max(0, width - 3))}...`;
}
