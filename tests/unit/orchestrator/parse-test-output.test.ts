import { describe, expect, test } from "bun:test";
import { parseTestOutput } from "../../../src/orchestrator/parse-test-output.js";

describe("parseTestOutput", () => {
  test("parses bun-style summary + coverage table", () => {
    const raw = [
      "tests/foo.test.ts:",
      "(pass) reads files",
      "All files                | 99.75 | 100.00",
      "",
      " 304 pass",
      " 0 fail",
      "Ran 304 tests across 33 files.",
    ].join("\n");
    const r = parseTestOutput(raw, true);
    expect(r.passed).toBe(304);
    expect(r.failed).toBe(0);
    expect(r.skipped).toBe(0);
    expect(r.coverage).toBeCloseTo(99.75, 2);
    expect(r.raw).toBe(raw);
    expect(r.success).toBe(true);
  });

  test("parses jest-style summary", () => {
    const raw = "Tests: 5 passed, 2 failed, 1 skipped\nCoverage: 87.5%";
    const r = parseTestOutput(raw, false);
    expect(r.passed).toBe(5);
    expect(r.failed).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.coverage).toBe(87.5);
    expect(r.success).toBe(false);
  });

  test("returns 0 for unmatched fields without crashing", () => {
    const r = parseTestOutput("nothing useful here", true);
    expect(r.passed).toBe(0);
    expect(r.failed).toBe(0);
    expect(r.skipped).toBe(0);
    expect(r.coverage).toBe(0);
  });

  test("ignores coverage values above 100 (false-positive guard)", () => {
    // "All files | 12345" must not parse as 12345% coverage.
    const r = parseTestOutput("All files | 12345 | 100", true);
    expect(r.coverage).toBe(0);
  });

  test("rejects version-string false positives like 'coverage v1.2.3'", () => {
    const r = parseTestOutput("running coverage v1.2.3 with the test suite", true);
    expect(r.coverage).toBe(0);
  });

  test("still parses 'Coverage: 99' without a decimal", () => {
    const r = parseTestOutput("Coverage: 99", true);
    expect(r.coverage).toBe(99);
  });

  test("preserves raw output verbatim", () => {
    const raw = "  weird   spacing   \n5 pass\n";
    const r = parseTestOutput(raw, true);
    expect(r.raw).toBe(raw);
    expect(r.passed).toBe(5);
  });
});
