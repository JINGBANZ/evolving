/**
 * Pure summarizer: collapses a list of project-internal {@link ViolationEvent}s
 * into the {@link ViolationSummary} shape consumed by cycle log entries.
 *
 * ASRT (`@anthropic-ai/sandbox-runtime`) emits raw `SandboxViolationEvent`
 * objects (`{ line, command?, encodedCommand?, timestamp }`). The orchestrator
 * (`runCycle`'s `resolveViolations`) parses those into the structured shape
 * here via {@link parseAsrtEvent} and then calls {@link summarizeViolations}.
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

export interface AsrtRawEvent {
  line: string;
  command?: string;
  encodedCommand?: string;
  timestamp: Date | string;
}

/**
 * Parse one raw ASRT violation event into the project's `ViolationEvent`
 * shape. macOS sandbox-exec lines look like
 *
 *   `<process>(pid) deny(N) <action> <path-or-resource>`
 *
 * (after ASRT strips the leading `Sandbox: ` prefix). Linux bwrap deny
 * messages are less structured — they're stderr from bwrap with a path
 * embedded somewhere. We look for the first absolute-path or hostname-
 * shaped token in the line; if none exists, the entire line becomes the
 * `path` field so the cycle log still surfaces the offender even when
 * the parser can't extract a structured target. No throws; this is a
 * best-effort heuristic over a documented-but-loose upstream format.
 */
export function parseAsrtEvent(raw: AsrtRawEvent): ViolationEvent {
  const line = raw.line.trim();
  const ts = raw.timestamp instanceof Date ? raw.timestamp.toISOString() : String(raw.timestamp);
  const category = categorizeFromLine(line);
  const path = extractPath(line, category);
  // The syscall slot carries the macOS action keyword when present (e.g.
  // `file-read-data`), or the sniffed category otherwise — readers cluster
  // on the discard `code` / `category`, so this is informational.
  const syscall = extractAction(line) ?? category;
  const event: ViolationEvent = { syscall, path, category, ts };
  if (raw.command) {
    event.argv = [raw.command];
  }
  return event;
}

function categorizeFromLine(line: string): ViolationEvent["category"] {
  const l = line.toLowerCase();
  if (
    l.includes("network") ||
    l.includes("inet") ||
    l.includes("connect") ||
    l.includes("remote tcp") ||
    l.includes("remote udp")
  ) {
    return "network";
  }
  if (l.includes("exec") || l.includes("process-exec")) return "exec";
  if (l.includes("write") || l.includes("create") || l.includes("unlink") || l.includes("delete")) {
    return "write";
  }
  if (l.includes("read") || l.includes("open") || l.includes("stat")) return "read";
  return "other";
}

function extractAction(line: string): string | undefined {
  const m = line.match(
    /\b(file-(?:read|write|create|delete|ioctl)[-\w]*|process-exec\*?|network-(?:outbound|bind|inbound)\*?|mach-lookup|ipc-posix-shm\*?)\b/,
  );
  return m?.[1];
}

function extractPath(line: string, category: ViolationEvent["category"]): string {
  // Network events frequently carry a `remote tcp "host:port"` or
  // `remote udp "host:port"` token; surface the host in that case.
  if (category === "network") {
    const remote = line.match(/remote\s+(?:tcp|udp)\s+"?([^":\s]+)/);
    if (remote?.[1]) return remote[1];
  }
  // First absolute-path token wins. Strip surrounding quotes/parens that
  // sandbox-exec emits around `(allow file-write* (subpath "/path"))`-shaped
  // detail lines.
  const abs = line.match(/(?:^|[\s("])(\/[^\s")]+)/);
  if (abs?.[1]) return abs[1];
  // Last-ditch fallback: pass the whole line through as the path. The
  // summarizer will treat it as an opaque key — sibling lines collapse on
  // exact match, which is still useful for grouping high-frequency
  // failures.
  return line;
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
  // Require true directory containment, not a bare string prefix: otherwise a
  // sibling like `/Users/x-backup/...` would falsely collapse under `~` when
  // home is `/Users/x`. The path must equal home or sit directly beneath it.
  if (absPath !== homePath && !absPath.startsWith(`${homePath}/`)) return absPath;
  const rel = absPath.slice(homePath.length).replace(/^\//, "");
  for (const root of COLLAPSE_ROOTS) {
    if (rel === root || rel.startsWith(`${root}/`)) return `~/${root}/`;
  }
  return `~/${rel}`;
}
