import { describe, expect, test } from "bun:test";
import { summarizeHistory } from "../../../src/agent-runtime/history.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

const baseFields = {
  duration_s: 60,
  tokens: { scout: 1000, worker: 5000, gatekeeper: 1500 },
};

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

function keep(cycle: number, task: string, learnings: string): CycleEntry {
  return {
    ...baseFields,
    status: "keep",
    cycle,
    timestamp: ts(cycle),
    commit: `abc${cycle}`,
    task,
    description: `did ${task}`,
    diffStats: emptyDiff,
    learnings,
  };
}

function discard(cycle: number, task: string, reason: string, learnings: string): CycleEntry {
  return {
    ...baseFields,
    status: "discard",
    code: "rejected",
    cycle,
    timestamp: ts(cycle),
    task,
    reason,
    phase: "gatekeeper",
    diffStats: emptyDiff,
    learnings,
  };
}

/** A failure-origin discard (formerly a crash). */
function failure(cycle: number, error: string, learnings: string): CycleEntry {
  return {
    ...baseFields,
    status: "discard",
    code: "runtime_error",
    cycle,
    timestamp: ts(cycle),
    task: null,
    reason: error,
    phase: "worker",
    learnings,
  };
}

function idle(cycle: number, learnings: string): CycleEntry {
  return {
    ...baseFields,
    status: "idle",
    cycle,
    timestamp: ts(cycle),
    learnings,
  };
}

describe("summarizeHistory", () => {
  test("returns a sentinel string when there are no entries", () => {
    expect(summarizeHistory([])).toContain("first cycle");
  });

  test("renders all entries in full when count is below recentCount", () => {
    const entries = [keep(1, "Task A", "lesson A"), discard(2, "Task B", "test fail", "lesson B")];
    const out = summarizeHistory(entries);
    expect(out).toContain("Last 2 cycles");
    expect(out).toContain("Task A");
    expect(out).toContain("lesson A");
    expect(out).toContain("Task B");
    expect(out).toContain("test fail");
    expect(out).toContain("lesson B");
    expect(out).not.toContain("Earlier");
  });

  test("splits into recent + older summary when over recentCount", () => {
    const entries: CycleEntry[] = [];
    for (let i = 1; i <= 25; i++) {
      entries.push(keep(i, `Task${i}`, `lesson${i}`));
    }
    const out = summarizeHistory(entries, { recentCount: 20 });
    expect(out).toContain("Last 20 cycles");
    expect(out).toContain("Earlier 5 cycles (summary)");
    expect(out).toContain("Task25");
    // Earlier section should be a summary, not full entries.
    expect(out).toContain("kept tasks:");
    expect(out).toContain("Task1");
  });

  test("counts statuses in the older summary", () => {
    const entries: CycleEntry[] = [
      keep(1, "K1", "x"),
      discard(2, "D1", "r", "x"),
      failure(3, "boom", "x"),
      idle(4, "x"),
      // recent block (forces the above into older):
      ...Array.from({ length: 5 }, (_, i) => keep(10 + i, `R${i}`, "x")),
    ];
    const out = summarizeHistory(entries, { recentCount: 5 });
    // The failure-origin discard folds into the discard count (no crash bucket).
    expect(out).toContain("keep=1 · discard=2 · idle=1");
  });

  test("flags tasks discarded twice in the older summary", () => {
    const entries: CycleEntry[] = [
      discard(1, "Refactor parser", "broke tests", "x"),
      discard(2, "Refactor parser", "broke tests again", "x"),
      keep(3, "different", "x"),
      ...Array.from({ length: 5 }, (_, i) => keep(10 + i, `R${i}`, "x")),
    ];
    const out = summarizeHistory(entries, { recentCount: 5 });
    expect(out).toContain("discarded ≥2 times");
    expect(out).toContain("Refactor parser");
  });

  test("renders 'things to remember' from older learnings", () => {
    const entries: CycleEntry[] = [
      discard(1, "T", "r", "Renaming X breaks callers; grep first."),
      keep(2, "T2", "Simplify by deleting branches."),
      ...Array.from({ length: 5 }, (_, i) => keep(10 + i, `R${i}`, "x")),
    ];
    const out = summarizeHistory(entries, { recentCount: 5 });
    expect(out).toContain("Things to remember");
    expect(out).toContain("grep first");
    expect(out).toContain("deleting branches");
  });

  test("drops older-summary first when over token threshold, keeps remembrance", () => {
    // Construct a long older block with short recent block.
    const older = Array.from({ length: 100 }, (_, i) =>
      keep(i + 1, `LongTaskTitle${i}_${"x".repeat(80)}`, `learning_${i}`),
    );
    const recent = Array.from({ length: 5 }, (_, i) => keep(200 + i, `R${i}`, "rec"));
    const out = summarizeHistory([...older, ...recent], {
      recentCount: 5,
      tokenThreshold: 800, // forces drop
    });
    // Recent block must always be present.
    expect(out).toContain("Last 5 cycles");
    // The older "summary" section gets dropped before remembrance.
    // Either remembrance is kept (no "Earlier" header), or both fell off (just recent left).
    expect(out).not.toContain("Earlier 100 cycles (summary)");
  });

  test("keeps only recent block when even remembrance exceeds threshold", () => {
    const older = Array.from({ length: 200 }, (_, i) =>
      keep(i + 1, `T${i}`, `very long lesson number ${i} ${"y".repeat(60)}`),
    );
    const recent = Array.from({ length: 3 }, (_, i) => keep(400 + i, `R${i}`, "ok"));
    const out = summarizeHistory([...older, ...recent], {
      recentCount: 3,
      tokenThreshold: 100, // tiny — even remembrance must drop
    });
    expect(out).toContain("Last 3 cycles");
    expect(out).not.toContain("Things to remember");
    expect(out).not.toContain("Earlier");
  });

  test("renders a discard entry's reason in the recent block", () => {
    const entries = [discard(1, "Task X", "test regression", "lesson")];
    const out = summarizeHistory(entries);
    expect(out).toContain("Task X — test regression");
  });

  test("renders a failure-origin discard's phase + reason in the recent block", () => {
    const entries: CycleEntry[] = [
      {
        ...baseFields,
        status: "discard",
        code: "schema_invalid",
        cycle: 1,
        timestamp: ts(1),
        task: null,
        phase: "scout",
        reason: "schema mismatch",
        learnings: "next time validate input",
      },
    ];
    const out = summarizeHistory(entries);
    expect(out).toContain("(scout)");
    expect(out).toContain("schema mismatch");
  });
});
