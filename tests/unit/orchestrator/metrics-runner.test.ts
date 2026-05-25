import { describe, expect, test } from "bun:test";
import { runMetrics } from "../../../src/orchestrator/metrics-runner.js";
import type { SandboxManager } from "../../../src/sandbox/manager.js";

function countingSandbox(stdout: string): { sandbox: SandboxManager; calls: () => number } {
  let calls = 0;
  const sandbox = {
    spawn: async () => {
      calls += 1;
      return { exitCode: 0, stdout, stderr: "", timedOut: false, aborted: false };
    },
  } as unknown as SandboxManager;
  return { sandbox, calls: () => calls };
}

describe("runMetrics — reuse", () => {
  const metrics = { loc: { command: "echo 1" } };

  test("reuses a non-null carried value without spawning", async () => {
    const { sandbox, calls } = countingSandbox("999");
    const out = await runMetrics({
      cwd: "/x",
      cycleNumber: 1,
      metrics,
      sandbox,
      reuse: { snapshot: { loc: 42 }, valid: true },
    });
    expect(out.loc).toBe(42);
    expect(calls()).toBe(0);
  });

  test("spawns fresh when reuse is invalid", async () => {
    const { sandbox, calls } = countingSandbox("7");
    const out = await runMetrics({
      cwd: "/x",
      cycleNumber: 1,
      metrics,
      sandbox,
      reuse: { snapshot: { loc: 42 }, valid: false },
    });
    expect(out.loc).toBe(7);
    expect(calls()).toBe(1);
  });

  test("spawns fresh when the carried value is null", async () => {
    const { sandbox, calls } = countingSandbox("7");
    const out = await runMetrics({
      cwd: "/x",
      cycleNumber: 1,
      metrics,
      sandbox,
      reuse: { snapshot: { loc: null }, valid: true },
    });
    expect(out.loc).toBe(7);
    expect(calls()).toBe(1);
  });

  test("spawns normally when reuse is omitted entirely", async () => {
    const { sandbox, calls } = countingSandbox("7");
    const out = await runMetrics({
      cwd: "/x",
      cycleNumber: 1,
      metrics,
      sandbox,
    });
    expect(out.loc).toBe(7);
    expect(calls()).toBe(1);
  });

  test("respects sampling: a skipped metric stays null even with a valid carried value", async () => {
    const { sandbox, calls } = countingSandbox("7");
    const sampled = { loc: { command: "echo 1", sampleEveryNCycles: 3 } };
    const out = await runMetrics({
      cwd: "/x",
      cycleNumber: 2,
      metrics: sampled,
      sandbox,
      reuse: { snapshot: { loc: 42 }, valid: true },
    }); // 2 % 3 !== 0 → skip
    expect(out.loc).toBeNull();
    expect(calls()).toBe(0);
  });
});
