import { describe, expect, test } from "bun:test";
import { renderRetrospective } from "../../../src/cli/render-retrospective.js";
import type { RetrospectorOutput } from "../../../src/schema/agent-output.js";

const sampleOutput: RetrospectorOutput = {
  windowSize: 20,
  patterns: [
    {
      description: "5 of last 20 cycles discarded for non-binary success criteria",
      cycles: [3, 7, 11, 15, 18],
    },
    {
      description: "2 worker timeouts on src/auth/ tasks",
      cycles: [9, 13],
    },
  ],
  suggestions: [
    {
      promptFile: "scout",
      diff: "@@ -10,3 +10,5 @@\n line\n+new clause about binary success\n line\n",
      rationale: "Pattern 1 — Scout proposed multiple non-binary criteria.",
    },
    {
      promptFile: "worker",
      diff: "@@ -5,2 +5,3 @@\n line\n+new clause about scope\n",
      rationale: "Pattern 2 — Worker scope-creeps in src/auth/ specifically.",
    },
  ],
};

describe("renderRetrospective", () => {
  test("header lists window size, cycle range, and status counts", () => {
    const out = renderRetrospective({
      output: sampleOutput,
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: { first: 1, last: 20 },
        counts: { keep: 9, discard: 7, crash: 3, idle: 1 },
      },
    });
    expect(out).toContain("# Retrospective");
    expect(out).toContain("Generated: 2026-04-26T12:00:00.000Z");
    expect(out).toContain("Window: 20 cycles");
    expect(out).toContain("Cycle range: 1–20");
    expect(out).toContain("Counts: keeps 9 · discards 7 · crashes 3 · idles 1");
  });

  test("renders Observed Patterns section as a numbered list with cited cycles", () => {
    const out = renderRetrospective({
      output: sampleOutput,
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: { first: 1, last: 20 },
        counts: { keep: 9, discard: 7, crash: 3, idle: 1 },
      },
    });
    expect(out).toContain("## Observed Patterns");
    expect(out).toContain("1. 5 of last 20 cycles discarded for non-binary success criteria");
    expect(out).toContain("(cycles: 3, 7, 11, 15, 18)");
    expect(out).toContain("2. 2 worker timeouts on src/auth/ tasks");
    expect(out).toContain("(cycles: 9, 13)");
  });

  test("renders Suggested Prompt Edits with one subsection per prompt file", () => {
    const out = renderRetrospective({
      output: sampleOutput,
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: { first: 1, last: 20 },
        counts: { keep: 9, discard: 7, crash: 3, idle: 1 },
      },
    });
    expect(out).toContain("## Suggested Prompt Edits");
    expect(out).toContain("### scout.md");
    expect(out).toContain("### worker.md");
    expect(out).toContain("**Rationale:** Pattern 1");
    expect(out).toContain("**Rationale:** Pattern 2");
    // Diffs should be inside fenced code blocks tagged `diff`.
    expect(out).toContain("```diff");
    expect(out).toContain("@@ -10,3 +10,5 @@");
  });

  test('"no patterns" placeholder when patterns array is empty', () => {
    const out = renderRetrospective({
      output: { windowSize: 5, patterns: [], suggestions: [] },
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: { first: 1, last: 5 },
        counts: { keep: 5, discard: 0, crash: 0, idle: 0 },
      },
    });
    expect(out).toContain("## Observed Patterns");
    expect(out).toMatch(/no patterns/i);
    expect(out).toContain("## Suggested Prompt Edits");
    expect(out).toMatch(/no edits/i);
  });

  test("groups multiple suggestions for the same prompt file under one heading", () => {
    const output: RetrospectorOutput = {
      windowSize: 10,
      patterns: [],
      suggestions: [
        {
          promptFile: "scout",
          diff: "@@ -1 +1 @@\n-x\n+y\n",
          rationale: "first",
        },
        {
          promptFile: "scout",
          diff: "@@ -5 +5 @@\n-a\n+b\n",
          rationale: "second",
        },
      ],
    };
    const out = renderRetrospective({
      output,
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: null,
        counts: { keep: 0, discard: 0, crash: 0, idle: 0 },
      },
    });
    // Only one `### scout.md` heading even with two suggestions.
    const headingCount = out.match(/^### scout\.md$/gm)?.length ?? 0;
    expect(headingCount).toBe(1);
    expect(out).toContain("**Rationale:** first");
    expect(out).toContain("**Rationale:** second");
  });

  test("cycle range can be null when log is empty", () => {
    const out = renderRetrospective({
      output: { windowSize: 0, patterns: [], suggestions: [] },
      meta: {
        generatedAt: "2026-04-26T12:00:00.000Z",
        cycleRange: null,
        counts: { keep: 0, discard: 0, crash: 0, idle: 0 },
      },
    });
    // No "Cycle range:" line when there's no range to report.
    expect(out).not.toContain("Cycle range:");
  });
});
