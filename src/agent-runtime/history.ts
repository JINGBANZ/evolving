/**
 * Summarizes the cycle log for the Scout's prompt. Pure function — no
 * I/O, no clock dependency. The orchestrator calls this once per cycle
 * after reading `evolving.log.jsonl` and passes the result into the
 * Scout's input alongside the goal and baseline test results.
 *
 * Strategy per `wiki/specification.md` §8:
 *
 *   1. Last `recentCount` entries (default 20) — passed in full, with
 *      every entry's `learnings` field. This is the primary narrative
 *      memory: every cycle contributes one directed lesson for the next
 *      Scout.
 *   2. Older entries — compressed to: counts by status, kept task
 *      titles, tasks discarded twice (the "don't try this again" set),
 *      and a "things to remember" bullet list drawn from older
 *      `learnings` fields.
 *   3. If the assembled summary exceeds `tokenThreshold` (default
 *      4000), truncate the older-summary sections first; the "things
 *      to remember" list is preserved preferentially.
 *
 * Token estimation is char-based (`length / 4`). Fine for an 8% precision
 * cap that's a soft signal to the Scout's prompt size; not load-bearing
 * enough to take a tokenizer dependency.
 */

import { type CycleEntry, isCycleCompleted } from "../schema/log-entry.js";

export interface SummarizeHistoryOptions {
  /** How many trailing entries to render in full. Default: 20. */
  recentCount?: number;
  /** Soft cap (estimated tokens) on the assembled summary. Default: 4000. */
  tokenThreshold?: number;
}

const DEFAULT_RECENT = 20;
const DEFAULT_TOKEN_THRESHOLD = 4_000;
const CHARS_PER_TOKEN = 4;

export function summarizeHistory(
  entries: readonly CycleEntry[],
  options: SummarizeHistoryOptions = {},
): string {
  const { recentCount = DEFAULT_RECENT, tokenThreshold = DEFAULT_TOKEN_THRESHOLD } = options;

  if (entries.length === 0) {
    return "No prior cycles. This is the first cycle of the run.";
  }

  const splitAt = Math.max(0, entries.length - recentCount);
  const older = entries.slice(0, splitAt);
  const recent = entries.slice(splitAt);

  const recentBlock = renderRecent(recent);
  const olderBlock = older.length > 0 ? renderOlderSummary(older) : null;
  const rememberBlock = older.length > 0 ? renderThingsToRemember(older) : null;

  let assembled = compose(recentBlock, olderBlock, rememberBlock);

  if (estimatedTokens(assembled) <= tokenThreshold) {
    return assembled;
  }

  // Over budget — drop older-summary first; rememberBlock is preserved
  // preferentially because it's the highest signal-per-token chunk.
  assembled = compose(recentBlock, null, rememberBlock);
  if (estimatedTokens(assembled) <= tokenThreshold) {
    return assembled;
  }

  // Still over budget — keep just the recent block, dropping the
  // remembrance list as well. Recent entries stay because their
  // learnings are the directed lessons the next Scout most needs.
  return recentBlock;
}

function compose(...blocks: Array<string | null>): string {
  return blocks.filter((b): b is string => b !== null).join("\n\n");
}

function estimatedTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function renderRecent(recent: readonly CycleEntry[]): string {
  const lines: string[] = [`# Last ${recent.length} cycles`];
  for (const entry of recent) {
    lines.push(renderEntry(entry));
  }
  return lines.join("\n");
}

function renderEntry(entry: CycleEntry): string {
  const head = `- cycle ${entry.cycle} [${entry.status}]`;
  let middle: string;
  switch (entry.status) {
    case "keep":
      middle = ` ${entry.task}`;
      break;
    case "discard":
      // A completed cycle (Gatekeeper verdict) renders task + reason; a cycle
      // that broke before a verdict carries its signal in phase + reason.
      middle = isCycleCompleted(entry.code)
        ? ` ${entry.task ?? "(unknown)"} — ${entry.reason}`
        : ` (${entry.phase}) ${entry.reason}`;
      break;
    case "idle":
      middle = "";
      break;
  }
  return `${head}${middle}\n  learnings: ${entry.learnings}`;
}

function renderOlderSummary(older: readonly CycleEntry[]): string {
  const counts = { keep: 0, discard: 0, idle: 0 };
  const keptTitles: string[] = [];
  const discardCounts = new Map<string, number>();

  for (const entry of older) {
    counts[entry.status]++;
    if (entry.status === "keep") keptTitles.push(entry.task);
    // "Discarded ≥2 times" is a retry-the-same-task signal, so only completed
    // cycles (a Gatekeeper verdict on a real task) count — a cycle that broke
    // before a verdict isn't a judgement on the task.
    if (entry.status === "discard" && isCycleCompleted(entry.code) && entry.task !== null) {
      discardCounts.set(entry.task, (discardCounts.get(entry.task) ?? 0) + 1);
    }
  }

  const doubleDiscards = [...discardCounts.entries()]
    .filter(([, n]) => n >= 2)
    .map(([task]) => task);

  const parts: string[] = [
    `# Earlier ${older.length} cycles (summary)`,
    `- counts: keep=${counts.keep} · discard=${counts.discard} · idle=${counts.idle}`,
  ];
  if (keptTitles.length > 0) parts.push(`- kept tasks: ${keptTitles.join("; ")}`);
  if (doubleDiscards.length > 0) {
    parts.push(`- tasks discarded ≥2 times (avoid retrying as-is): ${doubleDiscards.join("; ")}`);
  }
  return parts.join("\n");
}

function renderThingsToRemember(older: readonly CycleEntry[]): string {
  const learnings = older.map((e) => e.learnings.trim()).filter((s) => s.length > 0);
  if (learnings.length === 0) return "";

  const lines = ["# Things to remember (older learnings)"];
  for (const lesson of learnings) lines.push(`- ${lesson}`);
  return lines.join("\n");
}
