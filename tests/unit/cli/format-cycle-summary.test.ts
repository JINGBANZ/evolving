import { describe, expect, test } from "bun:test";
import { formatCycleSummary } from "../../../src/cli/run.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

// Shared base for the discriminated-union variants. Only the fields
// `formatCycleSummary` reads matter; the rest satisfy the `CycleEntry` type.
const base = {
  cycle: 1,
  timestamp: "2026-06-05T12:00:00.000Z",
  duration_s: 300.1,
  tokens: { scout: 0, worker: 0, gatekeeper: 0 },
  learnings: "x",
};

describe("formatCycleSummary", () => {
  test("surfaces the phase, code, and reason for a discard", () => {
    const entry: CycleEntry = {
      ...base,
      status: "discard",
      code: "timed_out",
      task: null,
      reason: "agent runtime timed out",
      phase: "scout",
    };
    expect(formatCycleSummary(entry)).toBe(
      "cycle 1: discard (scout phase: timed_out — agent runtime timed out) · 300.1s · 0 tokens",
    );
  });

  test("truncates a long discard reason so the summary stays one tidy line", () => {
    const entry: CycleEntry = {
      ...base,
      status: "discard",
      code: "rejected",
      task: "do the thing",
      reason: "r".repeat(500),
      phase: "gatekeeper",
    };
    const line = formatCycleSummary(entry);
    expect(line).toContain("(gatekeeper phase: rejected — ");
    expect(line).toContain("…");
    // The 500-char reason is capped (120) rather than dumped verbatim.
    expect(line).not.toContain("r".repeat(200));
  });

  test("leaves a non-discard status bare (no parenthetical)", () => {
    const entry: CycleEntry = { ...base, status: "idle" };
    expect(formatCycleSummary(entry)).toBe("cycle 1: idle · 300.1s · 0 tokens");
  });
});
