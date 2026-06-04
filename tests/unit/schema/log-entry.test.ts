import { describe, expect, test } from "bun:test";
import {
  cycleEntry,
  cycleEntryJsonSchema,
  diffStats,
  scalarStats,
  testSnapshot,
  violationSummary,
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
  const gatekeeperDiscard = {
    ...baseCommon,
    status: "discard" as const,
    code: "rejected" as const,
    task: "Refactor",
    reason: "scope creep",
    phase: "gatekeeper" as const,
    diffStats: exampleDiffStats,
  };

  test("parses and narrows a Gatekeeper-origin discard", () => {
    const parsed = cycleEntry.parse(gatekeeperDiscard);
    if (parsed.status !== "discard") throw new Error("narrowing failed");
    expect(parsed.code).toBe("rejected");
    expect(parsed.task).toBe("Refactor");
  });

  test.each([
    "rejected",
    "regression",
    "stalled",
    "timed_out",
    "token_budget_exhausted",
    "schema_invalid",
    "runtime_error",
  ] as const)("accepts code=%s", (code) => {
    expect(cycleEntry.safeParse({ ...gatekeeperDiscard, code }).success).toBe(true);
  });

  test("rejects unknown code", () => {
    expect(cycleEntry.safeParse({ ...gatekeeperDiscard, code: "made-up" }).success).toBe(false);
  });

  test("requires the code field", () => {
    const { code: _drop, ...withoutCode } = gatekeeperDiscard;
    expect(cycleEntry.safeParse(withoutCode).success).toBe(false);
  });

  test("failure-origin discard: null task, no diffStats", () => {
    const entry = {
      ...baseCommon,
      status: "discard" as const,
      code: "runtime_error" as const,
      task: null,
      reason: "Worker phase crashed (boom)",
      phase: "worker" as const,
    };
    const parsed = cycleEntry.parse(entry);
    if (parsed.status !== "discard") throw new Error("narrowing failed");
    expect(parsed.task).toBeNull();
    expect(parsed.diffStats).toBeUndefined();
  });

  test("failure-origin discard may still carry a task (e.g. schema_invalid on gatekeeper)", () => {
    const entry = {
      ...baseCommon,
      status: "discard" as const,
      code: "schema_invalid" as const,
      task: "Add regression test",
      reason: "Gatekeeper produced malformed output",
      phase: "gatekeeper" as const,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("diffStats is optional", () => {
    const { diffStats: _drop, ...withoutDiff } = gatekeeperDiscard;
    expect(cycleEntry.safeParse(withoutDiff).success).toBe(true);
  });

  test("phase is required", () => {
    const { phase: _drop, ...withoutPhase } = gatekeeperDiscard;
    expect(cycleEntry.safeParse(withoutPhase).success).toBe(false);
  });

  test("rejects unknown phase", () => {
    expect(cycleEntry.safeParse({ ...gatekeeperDiscard, phase: "teardown" }).success).toBe(false);
  });
});

describe("crash status is removed", () => {
  test("the union rejects status: crash", () => {
    const entry = {
      ...baseCommon,
      status: "crash" as const,
      task: null,
      phase: "worker" as const,
      crashReason: "runtime_error" as const,
      error: "boom",
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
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

describe("ViolationSummary", () => {
  const sample = {
    total: 3,
    topDeniedPaths: [
      { path: "/etc/passwd", count: 2, syscallCategory: "read" as const },
      { path: "/usr/bin/curl", count: 1, syscallCategory: "exec" as const },
    ],
  };

  test("round-trips a valid summary", () => {
    expect(violationSummary.parse(sample)).toEqual(sample);
  });

  test("accepts empty topDeniedPaths", () => {
    expect(violationSummary.safeParse({ total: 0, topDeniedPaths: [] }).success).toBe(true);
  });

  test("rejects count: 0 (must be positive)", () => {
    const bad = {
      total: 1,
      topDeniedPaths: [{ path: "/x", count: 0, syscallCategory: "read" as const }],
    };
    expect(violationSummary.safeParse(bad).success).toBe(false);
  });

  test("rejects negative total", () => {
    expect(violationSummary.safeParse({ total: -1, topDeniedPaths: [] }).success).toBe(false);
  });

  test("rejects topDeniedPaths longer than 5", () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      path: `/p${i}`,
      count: 1,
      syscallCategory: "read" as const,
    }));
    expect(violationSummary.safeParse({ total: 6, topDeniedPaths: six }).success).toBe(false);
  });

  test("rejects unknown syscallCategory", () => {
    const bad = {
      total: 1,
      topDeniedPaths: [{ path: "/x", count: 1, syscallCategory: "bogus" }],
    };
    expect(violationSummary.safeParse(bad).success).toBe(false);
  });

  test("accepts all defined syscall categories", () => {
    for (const syscallCategory of ["read", "write", "exec", "network", "other"] as const) {
      expect(
        violationSummary.safeParse({
          total: 1,
          topDeniedPaths: [{ path: "/x", count: 1, syscallCategory }],
        }).success,
      ).toBe(true);
    }
  });
});

describe("violations field on every entry variant", () => {
  const exampleViolations = {
    total: 4,
    topDeniedPaths: [
      { path: "/etc/shadow", count: 3, syscallCategory: "read" as const },
      { path: "/api.example.com", count: 1, syscallCategory: "network" as const },
    ],
  };

  test("keep entry accepts violations", () => {
    const entry = {
      ...baseCommon,
      status: "keep" as const,
      commit: "abc123",
      task: "Add regression test",
      description: "desc",
      diffStats: exampleDiffStats,
      violations: exampleViolations,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("discard entry accepts violations", () => {
    const entry = {
      ...baseCommon,
      status: "discard" as const,
      code: "rejected" as const,
      task: "Refactor",
      reason: "scope creep",
      phase: "gatekeeper" as const,
      diffStats: exampleDiffStats,
      violations: exampleViolations,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("failure-origin discard entry accepts violations", () => {
    const entry = {
      ...baseCommon,
      status: "discard" as const,
      code: "runtime_error" as const,
      task: null,
      reason: "boom",
      phase: "setup" as const,
      violations: exampleViolations,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("idle entry accepts violations", () => {
    const entry = {
      ...baseCommon,
      status: "idle" as const,
      violations: exampleViolations,
    };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("violations is optional (parses without it)", () => {
    const entry = { ...baseCommon, status: "idle" as const };
    expect(cycleEntry.safeParse(entry).success).toBe(true);
  });

  test("rejects malformed violations on a variant", () => {
    const entry = {
      ...baseCommon,
      status: "idle" as const,
      violations: { total: -1, topDeniedPaths: [] },
    };
    expect(cycleEntry.safeParse(entry).success).toBe(false);
  });
});
