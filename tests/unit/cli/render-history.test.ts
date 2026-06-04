import { describe, expect, test } from "bun:test";
import { renderHistory } from "../../../src/cli/render-history.js";
import type { CycleEntry, CyclePhase } from "../../../src/schema/log-entry.js";

const emptyDiff = {
  codeFilesChanged: [],
  testFilesChanged: [],
  codeLinesAdded: 0,
  codeLinesRemoved: 0,
  testLinesAdded: 0,
  testLinesRemoved: 0,
  assertionsAdded: 0,
  assertionsRemoved: 0,
  testsDeleted: 0,
};

function ts(cycle: number): string {
  return new Date(2026, 0, cycle).toISOString();
}

function tokens(total: number) {
  // Split arbitrarily; only the sum matters for renderer tests.
  return { scout: 0, worker: total, gatekeeper: 0 };
}

function snap(coverage: number, passed = 10, failed = 0) {
  return { passed, failed, coverage };
}

function keep(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  task: string;
  baselineCov?: number;
  postWorkCov?: number;
  metrics?: CycleEntry["metrics"];
  violations?: CycleEntry["violations"];
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "keep",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    commit: `abc${args.cycle}`,
    task: args.task,
    description: `did ${args.task}`,
    diffStats: emptyDiff,
    learnings: "",
    tests: {
      baseline: args.baselineCov !== undefined ? snap(args.baselineCov) : undefined,
      postWork: args.postWorkCov !== undefined ? snap(args.postWorkCov) : undefined,
    },
    metrics: args.metrics,
    violations: args.violations,
  };
}

function discard(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  task: string;
  code?: "rejected" | "regression";
  reason?: string;
  baselineCov?: number;
  postWorkCov?: number;
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "discard",
    code: args.code ?? "rejected",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    task: args.task,
    reason: args.reason ?? "rejected",
    phase: "gatekeeper",
    diffStats: emptyDiff,
    learnings: "",
    tests: {
      baseline: args.baselineCov !== undefined ? snap(args.baselineCov) : undefined,
      postWork: args.postWorkCov !== undefined ? snap(args.postWorkCov) : undefined,
    },
  };
}

/** A failure-origin discard (formerly a crash): no diff, typed failure `code`. */
function failure(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  phase: CyclePhase;
  error: string;
  task?: string | null;
  baselineCov?: number;
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "discard",
    code: "runtime_error",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    task: args.task ?? null,
    reason: args.error,
    phase: args.phase,
    learnings: "",
    tests: args.baselineCov !== undefined ? { baseline: snap(args.baselineCov) } : undefined,
  };
}

function idle(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  baselineCov?: number;
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "idle",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    learnings: "",
    tests: args.baselineCov !== undefined ? { baseline: snap(args.baselineCov) } : undefined,
  };
}

describe("renderHistory — table rows", () => {
  test('"no cycles yet" message when entries are empty', () => {
    const out = renderHistory([], {});
    expect(out).toContain("no cycles yet");
  });

  test("keep row shows cycle, status, duration, tokens, coverage before→after, task", () => {
    const entries = [
      keep({
        cycle: 41,
        duration_s: 6 * 60 + 12,
        tokens: 48_000,
        task: "Add regression test",
        baselineCov: 78,
        postWorkCov: 79,
      }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("41");
    expect(out).toContain("keep");
    expect(out).toContain("6m 12s");
    expect(out).toContain("48k");
    expect(out).toContain("78 → 79");
    expect(out).toContain("Add regression test");
  });

  test("table header includes Start and End columns and rows render local YYYY-MM-DD HH:MM:SS", () => {
    // `ts(cycle)` is `new Date(2026, 0, cycle).toISOString()` — that's local
    // midnight on Jan `cycle`, so rendering the timestamp back in local time
    // yields `2026-01-01 00:00:00` regardless of the machine's TZ.
    // End = start + 90s = `2026-01-01 00:01:30`.
    const entries = [keep({ cycle: 1, duration_s: 90, task: "t1" })];
    const out = renderHistory(entries, {});
    expect(out).toContain("Start");
    expect(out).toContain("End");
    const lines = out.split("\n");
    const row = lines.find((l) => /^\s*1\s+keep/.test(l));
    expect(row).toBeDefined();
    if (row) {
      expect(row).toContain("2026-01-01 00:00:00");
      expect(row).toContain("2026-01-01 00:01:30");
    }
  });

  test("idle row shows just baseline coverage and `—` for task", () => {
    const entries = [idle({ cycle: 44, duration_s: 8, tokens: 3_000, baselineCov: 79 })];
    const out = renderHistory(entries, {});
    expect(out).toContain("idle");
    expect(out).toContain("0m 08s");
    expect(out).toContain("3k");
    expect(out).toMatch(/\b79\b(?!\s*→)/); // 79, not "79 → ..."
    expect(out).toContain("—");
  });

  test("failure-origin discard shows `—` for coverage and parenthesized failure detail in task", () => {
    const entries = [
      failure({
        cycle: 43,
        duration_s: 62,
        tokens: 5_000,
        phase: "worker",
        error: "writeFile rejected path",
      }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("discard");
    expect(out).toContain("1m 02s");
    expect(out).toContain("5k");
    // The typed failure `code` renders alongside the free-form reason so
    // dashboards can cluster on the stable taxonomy without parsing prose.
    expect(out).toMatch(/\(worker phase: runtime_error — writeFile rejected path\)/);
    // The Coverage column should show `—` for a failure without a baseline.
    expect(out).toMatch(/discard[^\n]*—/);
  });

  test("failure-origin discard renders the failure detail even when it carries a task", () => {
    // e.g. schema_invalid on the gatekeeper — the Scout produced a task, but the
    // failure `code`/`phase` is the useful signal, so it still renders.
    const entries = [
      failure({ cycle: 9, phase: "gatekeeper", error: "malformed output", task: "Refactor X" }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toMatch(/\(gatekeeper phase: runtime_error — malformed output\)/);
  });

  test("discard row shows before→after coverage and Scout's task", () => {
    const entries = [
      discard({
        cycle: 42,
        duration_s: 4 * 60 + 33,
        tokens: 32_000,
        task: "Refactor auth middleware",
        baselineCov: 79,
        postWorkCov: 79,
      }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("discard");
    expect(out).toContain("4m 33s");
    expect(out).toContain("32k");
    expect(out).toContain("79 → 79");
    expect(out).toContain("Refactor auth middleware");
  });
});

describe("renderHistory — summary footer", () => {
  test("counts each status, computes keep rate, sums tokens, shows coverage trend", () => {
    const entries: CycleEntry[] = [
      keep({
        cycle: 1,
        duration_s: 60,
        tokens: 1_000,
        task: "t1",
        baselineCov: 60,
        postWorkCov: 65,
      }),
      keep({
        cycle: 2,
        duration_s: 120,
        tokens: 2_000,
        task: "t2",
        baselineCov: 65,
        postWorkCov: 70,
      }),
      discard({
        cycle: 3,
        duration_s: 60,
        tokens: 1_000,
        task: "t3",
        baselineCov: 70,
        postWorkCov: 70,
      }),
      idle({ cycle: 4, duration_s: 10, tokens: 500, baselineCov: 70 }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("4 cycles shown");
    expect(out).toContain("keeps 2");
    expect(out).toContain("discards 1");
    expect(out).toContain("idles 1");
    expect(out).toContain("keep rate 50%");
    // cumulative tokens 4500 -> "4k" or "4.5k". Allow either spelling.
    expect(out).toMatch(/cumulative tokens (4\.5k|4500|5k)/);
    expect(out).toContain("coverage trend 60 → 70 (+10)");
  });

  test("failure-origin discards count toward the discard total", () => {
    const entries: CycleEntry[] = [
      keep({ cycle: 1, task: "t1", baselineCov: 60, postWorkCov: 65 }),
      discard({ cycle: 2, task: "t2" }),
      failure({ cycle: 3, phase: "worker", error: "boom" }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("keeps 1");
    expect(out).toContain("discards 2");
  });

  test("coverage trend skips leading entries with no baseline", () => {
    // First entry fails before baseline; trend should anchor on cycle 2's baseline.
    const entries: CycleEntry[] = [
      failure({ cycle: 1, phase: "baseline", error: "exec failed" }), // no tests at all
      keep({ cycle: 2, task: "t", baselineCov: 60, postWorkCov: 70 }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("coverage trend 60 → 70 (+10)");
  });

  test("coverage trend omitted when no entry has a baseline coverage value", () => {
    // Only postWork present somewhere, but no baseline anywhere — trend
    // should be omitted (not rendered as `null → ...`).
    const entries: CycleEntry[] = [idle({ cycle: 1 })]; // no tests at all
    const out = renderHistory(entries, {});
    expect(out).not.toContain("coverage trend");
  });
});

describe("renderHistory — filters", () => {
  test("--since N filters out cycles below N", () => {
    const entries = [
      keep({ cycle: 1, task: "t1" }),
      keep({ cycle: 2, task: "t2" }),
      keep({ cycle: 3, task: "t3" }),
    ];
    const out = renderHistory(entries, { since: 2 });
    expect(out).not.toMatch(/\bt1\b/);
    expect(out).toMatch(/\bt2\b/);
    expect(out).toMatch(/\bt3\b/);
  });

  test("default shows last 50 cycles", () => {
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 60; i++) entries.push(keep({ cycle: i, task: `t${i}` }));
    const out = renderHistory(entries, {});
    expect(out).not.toMatch(/\bt1\b/); // first 10 dropped
    expect(out).toMatch(/\bt11\b/);
    expect(out).toMatch(/\bt60\b/);
    expect(out).toContain("50 cycles shown");
  });

  test("--all includes everything", () => {
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 60; i++) entries.push(keep({ cycle: i, task: `t${i}` }));
    const out = renderHistory(entries, { all: true });
    expect(out).toMatch(/\bt1\b/);
    expect(out).toMatch(/\bt60\b/);
    expect(out).toContain("60 cycles shown");
  });
});

describe("renderHistory — violations column", () => {
  test("column omitted entirely when no entry has violations", () => {
    const entries = [keep({ cycle: 1, task: "t1" }), keep({ cycle: 2, task: "t2" })];
    const out = renderHistory(entries, {});
    expect(out).not.toContain("Violations");
  });

  test("column appears when at least one entry has violations; format is `<count>: <top.path>`", () => {
    const entries = [
      keep({
        cycle: 1,
        task: "t1",
        violations: {
          total: 3,
          topDeniedPaths: [
            { path: "/etc/passwd", count: 2, syscallCategory: "read" },
            { path: "/usr/bin/foo", count: 1, syscallCategory: "exec" },
          ],
        },
      }),
      keep({ cycle: 2, task: "t2" }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("Violations");
    expect(out).toContain("3: /etc/passwd");
  });

  test("entry with no violations renders an empty cell when the column is shown", () => {
    const entries = [
      keep({
        cycle: 1,
        task: "t1",
        violations: {
          total: 1,
          topDeniedPaths: [{ path: "/secret", count: 1, syscallCategory: "read" }],
        },
      }),
      keep({ cycle: 2, task: "t2" }),
    ];
    const out = renderHistory(entries, {});
    const lines = out.split("\n");
    // Find the row for cycle 2 (no violations) — should not contain "/secret"
    // and should not show a count for itself.
    const row2 = lines.find((l) => /^\s*2\s+keep/.test(l));
    expect(row2).toBeDefined();
    if (row2) {
      expect(row2).not.toContain("/secret");
      expect(row2).not.toMatch(/\d+:\s/); // no `<count>: ` formatted cell
    }
  });

  test("falls back to bare count when topDeniedPaths is empty", () => {
    const entries = [
      keep({
        cycle: 1,
        task: "t1",
        violations: { total: 5, topDeniedPaths: [] },
      }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("Violations");
    // Cell shows just "5" with no colon since there's no top path.
    const lines = out.split("\n");
    const row = lines.find((l) => /^\s*1\s+keep/.test(l));
    expect(row).toBeDefined();
    if (row) {
      expect(row).toMatch(/\s5\s/);
      expect(row).not.toMatch(/5:/);
    }
  });
});

describe("renderHistory — sparklines", () => {
  const SPARK_CHARS = /[▁▂▃▄▅▆▇█]/;

  test("renders a coverage sparkline when at least one entry has coverage", () => {
    const entries = [
      keep({ cycle: 1, task: "a", baselineCov: 50, postWorkCov: 55 }),
      keep({ cycle: 2, task: "b", baselineCov: 55, postWorkCov: 60 }),
      keep({ cycle: 3, task: "c", baselineCov: 60, postWorkCov: 70 }),
    ];
    const out = renderHistory(entries, {});
    // Line whose label is exactly "coverage" (a sparkline), not the
    // "coverage trend ..." line in the footer.
    const line = out.split("\n").find((l) => /^coverage\s+[▁▂▃▄▅▆▇█]/.test(l));
    expect(line).toMatch(SPARK_CHARS);
  });

  test("renders keep-rate and tokens/cy sparklines", () => {
    const entries = [
      keep({ cycle: 1, task: "a", tokens: 1_000 }),
      discard({ cycle: 2, task: "b", tokens: 2_000 }),
      keep({ cycle: 3, task: "c", tokens: 3_000 }),
    ];
    const out = renderHistory(entries, {});
    const lines = out.split("\n");
    const keepLine = lines.find((l) => l.trim().startsWith("keep-rate"));
    const tokLine = lines.find((l) => l.trim().startsWith("tokens/cy"));
    expect(keepLine).toMatch(SPARK_CHARS);
    expect(tokLine).toMatch(SPARK_CHARS);
  });

  test("renders one sparkline per scalar metric encountered in entries", () => {
    const mkMetrics = (lint: number, loc: number) => ({
      lint: { baseline: lint, postWork: lint, direction: "lower" as const, improved: null },
      loc: { baseline: loc, postWork: loc, improved: null },
    });
    const entries = [
      keep({ cycle: 1, task: "a", metrics: mkMetrics(10, 1000) }),
      keep({ cycle: 2, task: "b", metrics: mkMetrics(8, 1010) }),
    ];
    const out = renderHistory(entries, {});
    const lines = out.split("\n");
    expect(lines.find((l) => l.trim().startsWith("lint"))).toBeDefined();
    expect(lines.find((l) => l.trim().startsWith("loc"))).toBeDefined();
  });

  test("buckets sparklines to a fixed 24-cell width past the threshold", () => {
    // 50 cycles → bucket into 24 cells. Without bucketing the line would be
    // 50 chars wide; with bucketing it's exactly 24.
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 50; i++) {
      entries.push(
        keep({ cycle: i, task: `t${i}`, baselineCov: 50 + i / 10, postWorkCov: 50 + i / 10 }),
      );
    }
    const out = renderHistory(entries, { all: true });
    const lines = out.split("\n");

    // Coverage sparkline: 24 chars after the 11-char label column.
    const cov = lines.find((l) => /^coverage\s+[▁▂▃▄▅▆▇█]/.test(l));
    expect(cov).toBeDefined();
    if (cov) expect(stripLabel(cov).length).toBe(24);

    const keepLine = lines.find((l) => l.trim().startsWith("keep-rate"));
    if (keepLine) expect(stripLabel(keepLine).length).toBe(24);

    const tokLine = lines.find((l) => l.trim().startsWith("tokens/cy"));
    if (tokLine) expect(stripLabel(tokLine).length).toBe(24);
  });
});

function stripLabel(line: string): string {
  // The renderer pads labels to an 11-char column, so the chars after that
  // are the sparkline payload.
  return line.slice(11);
}
