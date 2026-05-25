import { describe, expect, test } from "bun:test";
import {
  runBaselinePreflight,
  summarizeBaselineFailure,
} from "../../../src/cli/baseline-preflight.js";
import type { SandboxManager } from "../../../src/sandbox/manager.js";

function makeSandbox(result: {
  exitCode: number | null;
  stdout: string;
  stderr?: string;
  timedOut?: boolean;
}): SandboxManager {
  return {
    spawn: async () => ({
      stdout: result.stdout,
      stderr: result.stderr ?? "",
      exitCode: result.exitCode,
      violations: [],
      timedOut: result.timedOut ?? false,
      aborted: false,
    }),
  } as unknown as SandboxManager;
}

describe("runBaselinePreflight", () => {
  test("ok=true when the test command exits 0 with passing counts", async () => {
    const sandbox = makeSandbox({
      exitCode: 0,
      stdout: "12 pass\n0 fail\nAll files | 99 |\n",
    });
    const r = await runBaselinePreflight({
      cwd: "/work",
      command: "bun test",
      sandbox,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.result.passed).toBe(12);
      expect(r.result.failed).toBe(0);
      expect(r.result.coverage).toBe(99);
    }
  });

  test("ok result exposes the full TestResult", async () => {
    const sandbox = makeSandbox({
      exitCode: 0,
      stdout: "12 pass\n0 fail\nAll files | 99 |\n",
    });
    const r = await runBaselinePreflight({
      cwd: "/work",
      command: "bun test",
      sandbox,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.result).toBeDefined();
      expect(r.result.success).toBe(true);
      expect(typeof r.result.skipped).toBe("number");
      expect(typeof r.result.raw).toBe("string");
      // The carried TestResult reflects what the fake runner emitted.
      expect(r.result.passed).toBe(12);
      expect(r.result.failed).toBe(0);
      expect(r.result.coverage).toBe(99);
      expect(r.result.raw).toContain("12 pass");
    }
  });

  test("ok=false carries counts + a summary slice when the test command exits non-zero", async () => {
    const sandbox = makeSandbox({
      exitCode: 1,
      stdout:
        "bun test v1.x\n" +
        "(pass) something passes [1ms]\n" +
        "(fail) other thing fails [5ms]\n" +
        "error: expected 1 to be 2\n" +
        "5 pass\n1 fail\nAll files | 80 |\n",
    });
    const r = await runBaselinePreflight({
      cwd: "/work",
      command: "bun test",
      sandbox,
    });
    expect(r.ok).toBe(false);
    if (!r.ok && !("aborted" in r && r.aborted === true)) {
      expect(r.passed).toBe(5);
      expect(r.failed).toBe(1);
      // The summary should include the `(fail)` line so the user can
      // identify the broken test from the CLI output alone.
      expect(r.summary).toContain("(fail) other thing fails");
      expect(r.summary).toContain("error: expected 1 to be 2");
    }
  });

  test("ok=false when the test command times out (success requires exitCode===0 AND !timedOut)", async () => {
    const sandbox = makeSandbox({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });
    const r = await runBaselinePreflight({
      cwd: "/work",
      command: "bun test",
      sandbox,
      timeoutMs: 1000,
    });
    expect(r.ok).toBe(false);
  });
});

describe("summarizeBaselineFailure", () => {
  test("picks bun-style (fail) lines", () => {
    const raw = [
      "(pass) ok thing [0.1ms]",
      "(fail) broken thing [0.2ms]",
      "(pass) other ok [0.1ms]",
      "(fail) other broken [0.3ms]",
    ].join("\n");
    const out = summarizeBaselineFailure(raw);
    expect(out).toContain("(fail) broken thing");
    expect(out).toContain("(fail) other broken");
    expect(out).not.toContain("(pass) ok thing");
  });

  test("picks generic test-runner markers (FAIL, ✗, ✘, not ok, error:)", () => {
    const raw = [
      "FAIL tests/x.test.ts",
      "  ✗ should do X",
      "  ✘ should do Y",
      "not ok 3 - tap-style failure",
      "error: assertion failed",
    ].join("\n");
    const out = summarizeBaselineFailure(raw);
    expect(out).toContain("FAIL tests/x.test.ts");
    expect(out).toContain("✗ should do X");
    expect(out).toContain("✘ should do Y");
    expect(out).toContain("not ok 3 - tap-style failure");
    expect(out).toContain("error: assertion failed");
  });

  test("caps picked output at 20 lines so the CLI doesn't drown the user", () => {
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) lines.push(`(fail) test ${i}`);
    const out = summarizeBaselineFailure(lines.join("\n"));
    expect(out.split("\n").length).toBe(20);
  });

  test("falls back to the last 60 lines when no failure markers are present", () => {
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) lines.push(`opaque line ${i}`);
    const out = summarizeBaselineFailure(lines.join("\n"));
    const outLines = out.split("\n");
    expect(outLines.length).toBe(60);
    // Last 60 means lines 40..99.
    expect(outLines[0]).toBe("opaque line 40");
    expect(outLines[59]).toBe("opaque line 99");
  });

  test("fallback trims surrounding whitespace from the tail", () => {
    const out = summarizeBaselineFailure("\n\nlone line\n\n\n");
    expect(out).toBe("lone line");
  });
});
