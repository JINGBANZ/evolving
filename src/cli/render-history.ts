/**
 * Pure renderer for `evolving history` per spec §12.
 *
 * Takes the cycle log and produces a transparency table + summary footer
 * + sparklines. No I/O — the calling command loads the log and prints
 * the returned string.
 */

import { type CycleEntry, isCycleCompleted, type ViolationSummary } from "../schema/log-entry.js";

export interface RenderHistoryOptions {
  /** Show every cycle. Overrides the default 50-cycle window. */
  all?: boolean;
  /** Filter to cycles with `cycle >= since`. Applied before the default window. */
  since?: number;
}

const DEFAULT_WINDOW = 50;
const SPARK_CHARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const SPARK_WIDTH = 24;

export function renderHistory(entries: CycleEntry[], opts: RenderHistoryOptions): string {
  const filtered = filterEntries(entries, opts);
  if (filtered.length === 0) return "no cycles yet — run `evolving run` to get started.\n";

  const showViolations = filtered.some((e) => e.violations !== undefined);
  const table = renderTable(filtered, showViolations);
  const footer = renderFooter(filtered);
  const sparks = renderSparklines(filtered);

  return [table, "", footer, "", sparks].join("\n");
}

function filterEntries(entries: CycleEntry[], opts: RenderHistoryOptions): CycleEntry[] {
  let result = entries;
  if (opts.since !== undefined) {
    const cutoff = opts.since;
    result = result.filter((e) => e.cycle >= cutoff);
  }
  if (!opts.all && result.length > DEFAULT_WINDOW) {
    result = result.slice(-DEFAULT_WINDOW);
  }
  return result;
}

const VIOLATIONS_COL_WIDTH = 24;
const TIME_COL_WIDTH = 19; // "YYYY-MM-DD HH:MM:SS"
const TIME_HEADER = "Start".padEnd(TIME_COL_WIDTH, " ");
const END_HEADER = "End".padEnd(TIME_COL_WIDTH, " ");
const TIME_SEP = "-".repeat(TIME_COL_WIDTH);

function renderTable(entries: CycleEntry[], showViolations: boolean): string {
  const violationsHeader = showViolations
    ? `  ${"Violations".padEnd(VIOLATIONS_COL_WIDTH, " ")}`
    : "";
  const violationsSep = showViolations ? `  ${"-".repeat(VIOLATIONS_COL_WIDTH)}` : "";
  const header = `Cycle  Status   ${TIME_HEADER}  ${END_HEADER}  Duration  Tokens  Coverage${violationsHeader}  Task`;
  const sep = `-----  -------  ${TIME_SEP}  ${TIME_SEP}  --------  ------  --------${violationsSep}  --------------------------------------------`;
  const rows = entries.map((e) => renderRow(e, showViolations));
  return [header, sep, ...rows].join("\n");
}

function renderRow(entry: CycleEntry, showViolations: boolean): string {
  const cycle = String(entry.cycle).padStart(5, " ");
  const status = entry.status.padEnd(7, " ");
  const start = formatLocalTimestamp(entry.timestamp).padEnd(TIME_COL_WIDTH, " ");
  const end = formatLocalTimestamp(entry.timestamp, entry.duration_s).padEnd(TIME_COL_WIDTH, " ");
  const duration = formatDuration(entry.duration_s).padEnd(8, " ");
  const tokens = formatTokens(totalTokens(entry)).padEnd(6, " ");
  const coverage = renderCoverage(entry).padEnd(8, " ");
  const violations = showViolations
    ? `  ${renderViolations(entry.violations).padEnd(VIOLATIONS_COL_WIDTH, " ")}`
    : "";
  const task = renderTask(entry);
  return `${cycle}  ${status}  ${start}  ${end}  ${duration}  ${tokens}  ${coverage}${violations}  ${task}`;
}

function formatLocalTimestamp(iso: string, offsetSeconds = 0): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return formatDate(offsetSeconds === 0 ? d : new Date(d.getTime() + offsetSeconds * 1000));
}

function formatDate(d: Date): string {
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mo}-${dd} ${hh}:${mm}:${ss}`;
}

function renderViolations(v: ViolationSummary | undefined): string {
  if (v === undefined) return "";
  const top = v.topDeniedPaths[0];
  if (!top) return String(v.total);
  return `${v.total}: ${top.path}`;
}

function totalTokens(e: CycleEntry): number {
  return e.tokens.scout + e.tokens.worker + e.tokens.gatekeeper;
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  // Seconds zero-padded so columns line up (`0m 08s`, `1m 02s`, `4m 33s`).
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  // Under 10k: keep one decimal for legibility (e.g. 4.5k), but drop a
  // redundant `.0` (so 3000 → "3k", not "3.0k"). Whole k above that.
  if (k >= 10) return `${Math.round(k)}k`;
  const oneDecimal = k.toFixed(1);
  return oneDecimal.endsWith(".0") ? `${oneDecimal.slice(0, -2)}k` : `${oneDecimal}k`;
}

function renderCoverage(e: CycleEntry): string {
  const baseline = e.tests?.baseline?.coverage;
  const postWork = e.tests?.postWork?.coverage;
  switch (e.status) {
    case "keep":
      if (baseline === undefined || postWork === undefined) return "—";
      return `${fmtCov(baseline)} → ${fmtCov(postWork)}`;
    case "discard":
      // A Gatekeeper-path discard has both samples (before→after); a
      // failure-origin discard may have only the baseline (or neither),
      // so fall back to baseline-only rather than dropping to `—`.
      if (baseline !== undefined && postWork !== undefined) {
        return `${fmtCov(baseline)} → ${fmtCov(postWork)}`;
      }
      return baseline === undefined ? "—" : fmtCov(baseline);
    case "idle":
      return baseline === undefined ? "—" : fmtCov(baseline);
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

function fmtCov(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function renderTask(e: CycleEntry): string {
  switch (e.status) {
    case "keep":
      return e.task;
    case "discard":
      // A cycle that broke before a verdict surfaces the phase/code/reason —
      // the useful signal — even when the Scout had produced a task. A null
      // task forces the same label. A completed cycle (Gatekeeper verdict)
      // renders the Scout's task.
      return !isCycleCompleted(e.code) || e.task === null
        ? `(${e.phase} phase: ${e.code} — ${e.reason})`
        : e.task;
    case "idle":
      return "—";
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

function renderFooter(entries: CycleEntry[]): string {
  const counts = { keep: 0, discard: 0, idle: 0 };
  let totalDuration = 0;
  let cumulativeTokens = 0;
  for (const e of entries) {
    counts[e.status]++;
    totalDuration += e.duration_s;
    cumulativeTokens += totalTokens(e);
  }
  // Spec §12: "keep rate 45%" with 9 keeps across 20 total cycles → keeps over
  // every shown cycle, not just keep+discard.
  const keepRatePct = entries.length === 0 ? 0 : Math.round((counts.keep / entries.length) * 100);
  const avgDuration = formatDuration(totalDuration / entries.length);
  const tokensFmt = formatTokens(cumulativeTokens);

  const line1 =
    `${entries.length} cycles shown · ` +
    `keeps ${counts.keep} · discards ${counts.discard} · idles ${counts.idle}`;
  const line2 =
    `keep rate ${keepRatePct}% · ` +
    `avg duration ${avgDuration} · ` +
    `cumulative tokens ${tokensFmt}`;

  const trend = coverageTrend(entries);
  const lines = [line1, line2];
  if (trend) lines.push(trend);
  return lines.join("\n");
}

function coverageTrend(entries: CycleEntry[]): string | null {
  // First non-null coverage (baseline preferred over postWork) → last non-null
  // (postWork preferred). If we can't bracket the window, omit the trend line.
  let first: number | null = null;
  let last: number | null = null;
  for (const e of entries) {
    const b = e.tests?.baseline?.coverage;
    if (b !== undefined) {
      first = b;
      break;
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e) continue;
    const p = e.tests?.postWork?.coverage ?? e.tests?.baseline?.coverage;
    if (p !== undefined) {
      last = p;
      break;
    }
  }
  if (first === null || last === null) return null;
  const delta = last - first;
  const sign = delta >= 0 ? "+" : "";
  return `coverage trend ${fmtCov(first)} → ${fmtCov(last)} (${sign}${fmtCov(delta)})`;
}

function renderSparklines(entries: CycleEntry[]): string {
  const lines: string[] = [];

  const coverageSeries = entries.map(
    (e) => e.tests?.postWork?.coverage ?? e.tests?.baseline?.coverage ?? null,
  );
  if (coverageSeries.some((v) => v !== null)) {
    lines.push(formatSparkline("coverage", coverageSeries));
  }

  const metricNames = collectMetricNames(entries);
  for (const name of metricNames) {
    const series = entries.map((e) => {
      const m = e.metrics?.[name];
      if (!m) return null;
      return m.postWork ?? m.baseline ?? null;
    });
    lines.push(formatSparkline(name, series));
  }

  const keepSeries = entries.map((e) => (e.status === "keep" ? 1 : 0));
  lines.push(formatSparkline("keep-rate", keepSeries));

  const tokenSeries = entries.map(totalTokens);
  lines.push(formatSparkline("tokens/cy", tokenSeries));

  return lines.join("\n");
}

function collectMetricNames(entries: CycleEntry[]): string[] {
  const seen = new Set<string>();
  for (const e of entries) {
    for (const name of Object.keys(e.metrics ?? {})) {
      seen.add(name);
    }
  }
  return [...seen];
}

function formatSparkline(label: string, series: Array<number | null>): string {
  const buckets = bucket(series, SPARK_WIDTH);
  const values = buckets.map((b) => {
    const nums = b.filter((v): v is number => v !== null);
    if (nums.length === 0) return null;
    return nums.reduce((s, v) => s + v, 0) / nums.length;
  });

  const present = values.filter((v): v is number => v !== null);
  let chars: string;
  if (present.length === 0) {
    chars = "▁".repeat(values.length);
  } else {
    const min = Math.min(...present);
    const max = Math.max(...present);
    const span = max - min;
    chars = values
      .map((v) => {
        if (v === null) return " ";
        const idx =
          span === 0
            ? 0
            : Math.min(SPARK_CHARS.length - 1, Math.floor(((v - min) / span) * SPARK_CHARS.length));
        return SPARK_CHARS[idx];
      })
      .join("");
  }

  return `${label.padEnd(11, " ")}${chars}`;
}

function bucket<T>(arr: T[], width: number): T[][] {
  if (arr.length === 0) return [];
  if (arr.length <= width) return arr.map((x) => [x]);
  const buckets: T[][] = [];
  for (let i = 0; i < width; i++) {
    const start = Math.floor((i * arr.length) / width);
    const end = Math.floor(((i + 1) * arr.length) / width);
    buckets.push(arr.slice(start, end));
  }
  return buckets;
}
