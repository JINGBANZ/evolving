import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTestOutput, runTests } from "../../../src/orchestrator/test-runner.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-test-runner-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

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

describe("runTests — spawn + integration", () => {
  test("captures combined stdout/stderr and parses what it can", async () => {
    await withTempDir(async (dir) => {
      const script = "print.js";
      writeFileSync(
        join(dir, script),
        ["console.log('5 pass');", "console.error('All files | 80 |');"].join("\n"),
      );
      const result = await runTests({ cwd: dir, command: `node ${script}` });
      expect(result.success).toBe(true);
      expect(result.passed).toBe(5);
      expect(result.coverage).toBe(80);
      expect(result.raw).toContain("5 pass");
      expect(result.raw).toContain("All files");
    });
  });

  test("non-zero exit yields success: false even when output looks healthy", async () => {
    await withTempDir(async (dir) => {
      const script = "fail.js";
      writeFileSync(join(dir, script), ["console.log('5 pass');", "process.exit(1);"].join("\n"));
      const result = await runTests({ cwd: dir, command: `node ${script}` });
      expect(result.success).toBe(false);
      expect(result.passed).toBe(5);
    });
  });

  test("rejects compound test commands without spawning", async () => {
    await withTempDir(async (dir) => {
      const result = await runTests({ cwd: dir, command: "node x.js && rm -rf /" });
      expect(result.success).toBe(false);
      expect(result.raw).toContain("test command rejected");
    });
  });

  test("handles spawn errors (missing program) without throwing", async () => {
    await withTempDir(async (dir) => {
      const result = await runTests({
        cwd: dir,
        command: "evolving-nonexistent-program-zzz",
      });
      expect(result.success).toBe(false);
      expect(result.raw).toContain("spawn error");
    });
  });

  test("times out a hanging test command and reports failure", async () => {
    await withTempDir(async (dir) => {
      const script = "hang.js";
      writeFileSync(join(dir, script), "setInterval(() => {}, 1000);");
      const result = await runTests({
        cwd: dir,
        command: `node ${script}`,
        timeoutMs: 100,
      });
      expect(result.success).toBe(false);
    });
  });

  test("returns a failed result when the command tokenizes to nothing", async () => {
    await withTempDir(async (dir) => {
      const result = await runTests({ cwd: dir, command: "   " });
      expect(result.success).toBe(false);
      expect(result.raw).toContain("empty");
    });
  });
});
