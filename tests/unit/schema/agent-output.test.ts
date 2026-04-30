import { describe, expect, test } from "bun:test";
import {
  gatekeeperOutput,
  retrospectorOutput,
  scoutOutput,
  scoutOutputJsonSchema,
  workerOutput,
} from "../../../src/schema/agent-output.js";

describe("ScoutOutput", () => {
  test("task variant requires generalizable:true", () => {
    const valid = {
      kind: "task" as const,
      what: "Add edge-case test",
      why: "Coverage gap on empty input",
      where: ["src/parser.ts"],
      successCriteria: "Parser handles empty input without throwing.",
      scopeJustification: "One-line fix plus one test.",
      generalizable: true as const,
    };
    expect(scoutOutput.parse(valid)).toEqual(valid);
  });

  test("task variant rejects generalizable:false (schema invariant)", () => {
    const bad = {
      kind: "task",
      what: "x",
      why: "y",
      where: ["a"],
      successCriteria: "criterion",
      scopeJustification: "justification",
      generalizable: false,
    };
    expect(scoutOutput.safeParse(bad).success).toBe(false);
  });

  test("idle variant requires non-empty learnings", () => {
    const ok = { kind: "idle" as const, learnings: "No actionable task surfaced." };
    expect(scoutOutput.parse(ok)).toEqual(ok);

    const bad = { kind: "idle" as const, learnings: "" };
    expect(scoutOutput.safeParse(bad).success).toBe(false);
  });

  test("unknown kind is rejected", () => {
    expect(scoutOutput.safeParse({ kind: "plan" }).success).toBe(false);
  });

  test("exports a JSON Schema snapshot", () => {
    expect(scoutOutputJsonSchema).toMatchSnapshot();
  });

  test("task variant accepts optional confusions", () => {
    const valid = {
      kind: "task" as const,
      what: "x",
      why: "y",
      where: ["a"],
      successCriteria: "criterion",
      scopeJustification: "justification",
      generalizable: true as const,
      confusions: ["goal phrase 'UX' was ambiguous in this codebase"],
    };
    expect(scoutOutput.parse(valid).confusions).toEqual(valid.confusions);
  });

  test("idle variant accepts optional confusions", () => {
    const ok = {
      kind: "idle" as const,
      learnings: "No actionable task surfaced.",
      confusions: ["test runner version drifted between cycles"],
    };
    expect(scoutOutput.parse(ok).confusions).toEqual(ok.confusions);
  });

  test("confusions rejects empty strings inside the array", () => {
    const bad = {
      kind: "idle" as const,
      learnings: "x",
      confusions: ["", "valid note"],
    };
    expect(scoutOutput.safeParse(bad).success).toBe(false);
  });
});

describe("WorkerOutput", () => {
  test("round-trip preserves notes", () => {
    const w = { commitHash: "deadbeef", notes: "Refactored parser for empty-input path." };
    const parsed = workerOutput.parse(w);
    expect(parsed.notes).toBe(w.notes);
  });

  test("rejects empty commitHash", () => {
    expect(workerOutput.safeParse({ commitHash: "", notes: "x" }).success).toBe(false);
  });

  test("accepts optional confusions", () => {
    const w = {
      commitHash: "deadbeef",
      notes: "x",
      confusions: ["successCriteria phrasing didn't match observable test output"],
    };
    expect(workerOutput.parse(w).confusions).toEqual(w.confusions);
  });
});

describe("GatekeeperOutput", () => {
  test("status keep round-trip", () => {
    const g = {
      status: "keep" as const,
      reason: "Criterion met; diff is 15 lines confined to src/parser.ts.",
      simplification: false,
      learnings: "Empty-input guards pay off — consider same for tokenizer.",
    };
    expect(gatekeeperOutput.parse(g)).toEqual(g);
  });

  test("simplification is a required boolean", () => {
    const missing = { status: "keep", reason: "ok", learnings: "x" };
    expect(gatekeeperOutput.safeParse(missing).success).toBe(false);

    const wrongType = { ...missing, simplification: "true" };
    expect(gatekeeperOutput.safeParse(wrongType).success).toBe(false);
  });

  test("learnings required non-empty", () => {
    const bad = {
      status: "discard" as const,
      reason: "scope creep",
      simplification: false,
      learnings: "",
    };
    expect(gatekeeperOutput.safeParse(bad).success).toBe(false);
  });

  test("unknown status rejected", () => {
    const bad = {
      status: "maybe",
      reason: "x",
      simplification: false,
      learnings: "x",
    };
    expect(gatekeeperOutput.safeParse(bad).success).toBe(false);
  });

  test("accepts optional confusions", () => {
    const g = {
      status: "discard" as const,
      reason: "scope creep",
      simplification: false,
      learnings: "x",
      confusions: ["worker notes didn't justify the test edit, but classifier flagged it"],
    };
    expect(gatekeeperOutput.parse(g).confusions).toEqual(g.confusions);
  });
});

describe("RetrospectorOutput", () => {
  test("round-trips a rich example", () => {
    const r = {
      windowSize: 20,
      patterns: [
        {
          description: "5/20 discards for test regressions in src/auth",
          cycles: [3, 7, 9, 12, 18],
        },
      ],
      suggestions: [
        {
          promptFile: "scout" as const,
          diff: "--- a/scout.md\n+++ b/scout.md\n@@\n-foo\n+bar\n",
          rationale: "Scout repeatedly under-scopes auth tasks.",
        },
        {
          promptFile: "worker" as const,
          diff: "...",
          rationale: "Worker deletes test assertions without justification.",
        },
        {
          promptFile: "gatekeeper" as const,
          diff: "...",
          rationale: "Gatekeeper misses test-weakening.",
        },
      ],
    };
    expect(retrospectorOutput.parse(r)).toEqual(r);
  });

  test("suggestions[].promptFile is a strict literal union", () => {
    const bad = {
      windowSize: 1,
      patterns: [],
      suggestions: [{ promptFile: "retrospector", diff: "", rationale: "x" }],
    };
    expect(retrospectorOutput.safeParse(bad).success).toBe(false);
  });

  test("patterns[].cycles must be numbers", () => {
    const bad = {
      windowSize: 1,
      patterns: [{ description: "x", cycles: ["1"] }],
      suggestions: [],
    };
    expect(retrospectorOutput.safeParse(bad).success).toBe(false);
  });
});
