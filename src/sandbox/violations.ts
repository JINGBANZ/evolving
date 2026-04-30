/**
 * Pure summarizer: collapses a list of project-internal {@link ViolationEvent}s
 * into the {@link ViolationSummary} shape consumed by cycle log entries.
 *
 * Note: ASRT (`@anthropic-ai/sandbox-runtime`) emits raw `SandboxViolationEvent`
 * objects (`{ line, command?, encodedCommand?, timestamp }`). Parsing those into
 * the structured shape here is a separate concern handled by the integration
 * layer; this module is intentionally upstream-agnostic.
 *
 * Display rules (per spec §10):
 *   - Paths under `homePath` whose first segment matches a credential root
 *     ({@link COLLAPSE_ROOTS}) collapse to `~/<root>/` so sibling files do not
 *     leak filenames into the log.
 *   - Other paths under `homePath` are rewritten to `~/<rel>` verbatim.
 *   - Paths outside `homePath` (including hostnames in network events) pass
 *     through unchanged.
 *   - At most 5 entries are returned, sorted by descending count.
 *   - When multiple events collapse to the same display path, the first event's
 *     `category` is retained (no merging / "worst category" heuristic).
 */

import type { ViolationSummary } from "../schema/log-entry.js";

export interface ViolationEvent {
  syscall: string;
  path: string;
  category: "read" | "write" | "exec" | "network" | "other";
  ts: string;
  argv?: string[];
  pid?: number;
}

const COLLAPSE_ROOTS = [".ssh", ".aws", ".config/gh"];

export function summarizeViolations(
  events: ViolationEvent[],
  ctx: { homePath: string },
): ViolationSummary {
  const counts = new Map<string, { count: number; category: ViolationEvent["category"] }>();
  for (const e of events) {
    const display = displayPath(e.path, ctx.homePath);
    const x = counts.get(display);
    if (x) {
      x.count++;
    } else {
      // First-seen category wins; we deliberately do not merge / escalate.
      counts.set(display, { count: 1, category: e.category });
    }
  }
  const top = [...counts.entries()]
    .map(([path, v]) => ({ path, count: v.count, syscallCategory: v.category }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  return { total: events.length, topDeniedPaths: top };
}

function displayPath(absPath: string, homePath: string): string {
  if (!absPath.startsWith(homePath)) return absPath;
  const rel = absPath.slice(homePath.length).replace(/^\//, "");
  for (const root of COLLAPSE_ROOTS) {
    if (rel === root || rel.startsWith(`${root}/`)) return `~/${root}/`;
  }
  return `~/${rel}`;
}
