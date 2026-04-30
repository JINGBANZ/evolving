import { describe, expect, test } from "bun:test";
import {
  cycleEntry,
  cycleEntryJsonSchema,
  diffStats,
  scalarStats,
  testSnapshot,
} from "../../../src/schema/log-entry.js";

const baseCommon = {
  cycle: 7,
  timestamp: "2026-04-24T12:00:00.000Z",
  duration_s: 312,
  tokens: { scout: 100, worker: 2000, gatekeeper: 300 },
  learnings: "Narrow the scope on auth work next time.",
};

const exampleDiffStats = {
  codeFilesChanged: ["src/a.ts"],
  testFilesChanged: ["tests/a.test.ts"],
  codeLinesAdded: 10,
  codeLinesRemoved: 2,
  testLinesAdded: 8,
  testLinesRemoved: 0,
  assertionsAdded: 3,
  assertionsRemoved: 0,
  testsDeleted: 0,
};

describe("DiffStats", () => {
  test("round-trips", () => {
    expect(diffStats.parse(exampleDiffStats)).toEqual(exampleDiffStats);
  });
  test("rejects negative line counts", () => {
    expect(diffStats.safeParse({ ...exampleDiffStats, codeLinesAdded: -1 }).success).toBe(false);
  });
});

describe("TestSnapshot", () => {
  test("round-trips", () => {
    const s = { passed: 5, failed: 0, coverage: 91.2 };
    expect(testSnapshot.parse(s)).toEqual(s);
  });
});

describe("ScalarStats", () => {
  test("mixed directional, observational, and null endpoints", () => {
    const s = {
      lint: { baseline: 12, postWork: 8, direction: "lower" as const, improved: true },
      loc: { baseline: 1000, postWork: 1120, improved: null },
      lighthouse: { baseline: null, postWork: null, direction: "higher" as const, improved: null },
    };
    expect(scalarStats.parse(s)).toEqual(s);
  });
});

describe("KeepEntry", () => {
  test("parses with description distinct from learnings", () => {
    const entry = {
      ...baseCommon,
      status: "keep" as const,
      commit: "abc123",
      task: "Add regression test",
      description: "Added a test for empty input to the parser.",
      diffStats: exampleDiffStats,
      metrics: {
        lint: { baseline: 12, postWork: 8, direction: "lower" as const, improved: true },
      },
    };
    const parsed = cycleEntry.parse(entry);
    if (parsed.status !== "keep") throw new Error("narrowing failed");
    expect(parsed.description).toBe("Added a test for empty input to the parser.");
    expect(parsed.learnings).toBe(baseCommon.learnings);
  });
});

describe("DiscardEntry", () => {
  test("parses and narrows", () => {
    const entry = {
      ...baseCommon,
      status: "discard" as const,
      task: "Refactor",
      reason: "scope creep",
      diffStats: exampleDiffStats,
    };
    const parsed = cycleEntry.parse(entry);
    expect(parsed.status).toBe("discard");
  });
});

describe("CrashEntry", () => {
  test.each([
    "baseline",
    "scout",
    "worker",
    "test",
    "diff-classifier",
    "gatekeeper",
  ] as const)("accepts phase=%s", (phase) => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase,
      crashReason: "runtime_error" as const,
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("rejects unknown phase", () => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "teardown",
      crashReason: "runtime_error" as const,
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
  });

  test.each([
    "stalled",
    "timed_out",
    "token_budget_exhausted",
    "schema_invalid",
    "runtime_error",
  ] as const)("accepts crashReason=%s", (crashReason) => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "worker" as const,
      crashReason,
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("rejects unknown crashReason", () => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "worker" as const,
      crashReason: "made-up",
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
  });

  test("requires crashReason field", () => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "worker" as const,
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
  });

  test("task may be null", () => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "scout" as const,
      crashReason: "schema_invalid" as const,
      error: "schema fail",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });
});

describe("IdleEntry", () => {
  test("requires learnings, forbids task/commit/reason/phase", () => {
    const ok = { ...baseCommon, status: "idle" as const };
    expect(cycleEntry.safeParse(ok).success).toBe(true);

    const withTask = { ...ok, task: "x" } as unknown;
    expect(cycleEntry.safeParse(withTask).success).toBe(false);
  });

  test("rejects missing learnings", () => {
    const { learnings: _discard, ...minusLearnings } = baseCommon;
    const bad = { ...minusLearnings, status: "idle" as const };
    expect(cycleEntry.safeParse(bad).success).toBe(false);
  });
});

describe("Confusions field", () => {
  test("accepts per-source buckets on a keep entry", () => {
    const entry = {
      ...baseCommon,
      status: "keep" as const,
      commit: "abc",
      task: "T",
      description: "did stuff",
      diffStats: exampleDiffStats,
      confusions: {
        scout: ["goal said X but code said Y"],
        gatekeeper: ["worker note didn't justify test edit"],
      },
    };
    const parsed = cycleEntry.parse(entry);
    if (parsed.status !== "keep") throw new Error("narrowing failed");
    expect(parsed.confusions?.scout).toEqual(["goal said X but code said Y"]);
    expect(parsed.confusions?.gatekeeper).toEqual(["worker note didn't justify test edit"]);
    expect(parsed.confusions?.worker).toBeUndefined();
  });

  test("rejects empty strings inside a bucket", () => {
    const bad = {
      ...baseCommon,
      status: "idle" as const,
      confusions: { scout: [""] },
    };
    expect(cycleEntry.safeParse(bad).success).toBe(false);
  });

  test("optional — entry parses when confusions omitted", () => {
    const ok = { ...baseCommon, status: "idle" as const };
    expect(cycleEntry.safeParse(ok).success).toBe(true);
  });
});

describe("CycleEntry invariants", () => {
  test("metrics optional (parses when omitted)", () => {
    const entry = {
      ...baseCommon,
      status: "idle" as const,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("tokens.{scout,worker,gatekeeper} all required", () => {
    const entry = {
      ...baseCommon,
      tokens: { scout: 100, worker: 0 } as unknown as typeof baseCommon.tokens,
      status: "idle" as const,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
  });

  test("exports a JSON Schema snapshot", () => {
    expect(cycleEntryJsonSchema).toMatchSnapshot();
  });
});
