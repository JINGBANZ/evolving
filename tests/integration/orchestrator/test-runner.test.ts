import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTests } from "../../../src/orchestrator/test-runner.js";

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
