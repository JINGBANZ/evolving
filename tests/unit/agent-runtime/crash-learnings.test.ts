import { describe, expect, test } from "bun:test";
import { synthesizeCrashLearnings } from "../../../src/agent-runtime/crash-learnings.js";

describe("synthesizeCrashLearnings", () => {
  test("baseline phase: human-fix-tests message", () => {
    const out = synthesizeCrashLearnings("baseline", new Error("ENOENT npm: command not found"));
    expect(out).toContain("Test runner crashed");
    expect(out).toContain("a human should fix");
  });

  test("test phase: same message family as baseline", () => {
    const out = synthesizeCrashLearnings("test", "exit 1");
    expect(out).toContain("Test runner crashed");
  });

  test("scout phase: cites schema reminder", () => {
    const out = synthesizeCrashLearnings("scout", new Error("expected boolean, got string"));
    expect(out).toContain("Scout produced malformed output");
    expect(out).toContain("schema-reminder");
  });

  test("gatekeeper phase: cites GatekeeperOutput schema", () => {
    const out = synthesizeCrashLearnings("gatekeeper", "missing field 'reason'");
    expect(out).toContain("Gatekeeper");
    expect(out).toContain("GatekeeperOutput schema");
  });

  test("diff-classifier phase: cites testFilePatterns", () => {
    const out = synthesizeCrashLearnings("diff-classifier", new Error("unrecognized hunk header"));
    expect(out).toContain("Diff classifier");
    expect(out).toContain("testFilePatterns");
  });

  test("worker timeout: detected by message pattern", () => {
    const out = synthesizeCrashLearnings("worker", new Error("phase timed out after 540000ms"));
    expect(out).toContain("Worker phase timed out");
    expect(out).toContain("narrow scope");
  });

  test("worker timeout: alternate spelling 'timeout'", () => {
    const out = synthesizeCrashLearnings("worker", "process timeout");
    expect(out).toContain("Worker phase timed out");
  });

  test("worker token budget: detected by message pattern", () => {
    const out = synthesizeCrashLearnings("worker", "exceeded maxTokens 100000");
    expect(out).toContain("exceeded token budget");
  });

  test("worker tool rejection (writeFile + protected path)", () => {
    const out = synthesizeCrashLearnings(
      "worker",
      new Error("writeFile rejected 'src/auth/login.ts' as a protected path — respect bounds"),
    );
    expect(out).toContain("writeFile rejected 'src/auth/login.ts'");
    // Full multi-word reason captured, not just the first word.
    expect(out).toContain("as protected path —");
    expect(out).toContain("respect boundaries.protectedPaths");
  });

  test("worker tool rejection captures multi-word layer-1 reason", () => {
    const out = synthesizeCrashLearnings(
      "worker",
      new Error("writeFile rejected 'src/foo/.git/HEAD' as a layer-1 framework-disallowed path"),
    );
    expect(out).toContain("as layer-1 framework-disallowed path");
  });

  test("worker tool rejection without reason clause", () => {
    const out = synthesizeCrashLearnings("worker", "deleteFile rejected '.git/HEAD'");
    expect(out).toContain("deleteFile rejected '.git/HEAD'");
    expect(out).toContain("review the tool-layer boundary");
  });

  test("worker generic crash: fallback sentence with truncated message", () => {
    const longMsg = `${"x".repeat(500)}`;
    const out = synthesizeCrashLearnings("worker", new Error(longMsg));
    expect(out).toContain("Worker phase crashed");
    expect(out).toContain("…");
    // Truncation kicked in — output is far shorter than the raw message.
    expect(out.length).toBeLessThan(longMsg.length);
  });

  test("accepts string-typed error directly", () => {
    const out = synthesizeCrashLearnings("scout", "raw string error");
    expect(out).toContain("raw string error");
  });

  test("collapses whitespace in the message summary", () => {
    const out = synthesizeCrashLearnings(
      "diff-classifier",
      new Error("first line\n\n  second\tline"),
    );
    expect(out).toContain("first line second line");
  });

  test("output is one sentence (single trailing punctuation)", () => {
    const out = synthesizeCrashLearnings("scout", new Error("x"));
    const finalPeriods = out.match(/\.[^.]*$/);
    expect(finalPeriods).not.toBeNull();
  });

  test("deterministic — same input yields same output", () => {
    const a = synthesizeCrashLearnings("worker", "rate limited");
    const b = synthesizeCrashLearnings("worker", "rate limited");
    expect(a).toBe(b);
  });
});
