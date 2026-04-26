import { describe, expect, test } from "bun:test";
import { renderHistory } from "../../../src/cli/render-history.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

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
  };
}

function discard(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  task: string;
  reason?: string;
  baselineCov?: number;
  postWorkCov?: number;
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "discard",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    task: args.task,
    reason: args.reason ?? "rejected",
    diffStats: emptyDiff,
    learnings: "",
    tests: {
      baseline: args.baselineCov !== undefined ? snap(args.baselineCov) : undefined,
      postWork: args.postWorkCov !== undefined ? snap(args.postWorkCov) : undefined,
    },
  };
}

function crash(args: {
  cycle: number;
  duration_s?: number;
  tokens?: number;
  phase: CycleEntry extends infer T ? (T extends { phase: infer P } ? P : never) : never;
  error: string;
  task?: string | null;
  baselineCov?: number;
}): CycleEntry {
  return {
    cycle: args.cycle,
    timestamp: ts(args.cycle),
    status: "crash",
    duration_s: args.duration_s ?? 60,
    tokens: tokens(args.tokens ?? 1000),
    task: args.task ?? null,
    phase: args.phase,
    error: args.error,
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

  test("idle row shows just baseline coverage and `—` for task", () => {
    const entries = [idle({ cycle: 44, duration_s: 8, tokens: 3_000, baselineCov: 79 })];
    const out = renderHistory(entries, {});
    expect(out).toContain("idle");
    expect(out).toContain("0m 8s");
    expect(out).toContain("3k");
    expect(out).toMatch(/\b79\b(?!\s*→)/); // 79, not "79 → ..."
    expect(out).toContain("—");
  });

  test("crash before baseline shows `—` for coverage and parenthesized error in task", () => {
    const entries = [
      crash({
        cycle: 43,
        duration_s: 62,
        tokens: 5_000,
        phase: "worker",
        error: "writeFile rejected path",
      }),
    ];
    const out = renderHistory(entries, {});
    expect(out).toContain("crash");
    expect(out).toContain("1m 2s");
    expect(out).toContain("5k");
    expect(out).toMatch(/\(.*writeFile rejected path.*\)/);
    // The Coverage column should show `—` for crash without baseline.
    expect(out).toMatch(/crash[^\n]*—/);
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
    expect(out).toContain("crashes 0");
    expect(out).toContain("idles 1");
    expect(out).toContain("keep rate 50%");
    // cumulative tokens 4500 -> "4k" or "4.5k". Allow either spelling.
    expect(out).toMatch(/cumulative tokens (4\.5k|4500|5k)/);
    expect(out).toContain("coverage trend 60 → 70 (+10)");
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
    expect(out).not.toContain("t1");
    expect(out).toContain("t2");
    expect(out).toContain("t3");
  });

  test("default shows last 50 cycles", () => {
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 60; i++) entries.push(keep({ cycle: i, task: `t${i}` }));
    const out = renderHistory(entries, {});
    expect(out).not.toContain(" t1 "); // first 10 dropped
    expect(out).toContain("t11");
    expect(out).toContain("t60");
    expect(out).toContain("50 cycles shown");
  });

  test("--all includes everything", () => {
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 60; i++) entries.push(keep({ cycle: i, task: `t${i}` }));
    const out = renderHistory(entries, { all: true });
    expect(out).toContain("t1");
    expect(out).toContain("t60");
    expect(out).toContain("60 cycles shown");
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
});
