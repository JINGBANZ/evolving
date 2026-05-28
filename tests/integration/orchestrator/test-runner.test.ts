import { describe, expect, test } from "bun:test";
import { runTests } from "../../../src/orchestrator/test-runner.js";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";

interface MockOpts {
  result?: Partial<SandboxedSpawnResult>;
  /** When provided, replaces the canned result with this dynamic builder. */
  build?: (opts: SandboxedSpawnOpts) => SandboxedSpawnResult;
}

interface MockSandbox extends SandboxManager {
  calls: SandboxedSpawnOpts[];
}

function makeMockSandbox(opts: MockOpts = {}): MockSandbox {
  const calls: SandboxedSpawnOpts[] = [];
  const violations = { events: [] } as unknown as SandboxedSpawnResult["violations"];
  const defaults: SandboxedSpawnResult = {
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    aborted: false,
    violations,
  };
  return {
    calls,
    spawn: async (spawnOpts) => {
      calls.push(spawnOpts);
      if (opts.build) return opts.build(spawnOpts);
      return { ...defaults, ...opts.result };
    },
    violations: () => violations,
  };
}

describe("runTests — sandbox.spawn integration", () => {
  test("calls sandbox.spawn exactly once with the expected args", async () => {
    const sandbox = makeMockSandbox({ result: { stdout: "ok\n", exitCode: 0 } });
    await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
      timeoutMs: 12345,
    });
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0]).toEqual({
      cwd: "/tmp/work",
      command: "bun test",
      timeoutMs: 12345,
    });
  });

  test("uses a 30-minute default timeout when none is supplied", async () => {
    const sandbox = makeMockSandbox();
    await runTests({ cwd: "/tmp/work", command: "bun test", sandbox });
    expect(sandbox.calls[0]?.timeoutMs).toBe(30 * 60 * 1000);
  });

  test("forwards the caller-supplied AbortSignal into sandbox.spawn", async () => {
    // M1.3: the cycle's external AbortSignal must reach the test process
    // through this seam so SIGINT kills `bun test` instead of waiting on
    // the 30-minute default timeout.
    const sandbox = makeMockSandbox();
    const ctrl = new AbortController();
    await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
      signal: ctrl.signal,
    });
    expect(sandbox.calls[0]?.signal).toBe(ctrl.signal);
  });

  test("captures combined stdout/stderr and parses what it can on exit 0", async () => {
    const sandbox = makeMockSandbox({
      result: {
        stdout: "5 pass\n",
        stderr: "All files | 80 |\n",
        exitCode: 0,
      },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.success).toBe(true);
    expect(result.passed).toBe(5);
    expect(result.coverage).toBe(80);
    expect(result.raw).toContain("5 pass");
    expect(result.raw).toContain("--- stderr ---");
    expect(result.raw).toContain("All files");
  });

  test("non-zero exit + parsed failure → success: false", async () => {
    // The unambiguous case: runner reported a failing test AND exited
    // non-zero. Both signals agree; orchestrator treats as failed.
    const sandbox = makeMockSandbox({
      result: { stdout: "5 pass\n1 fail\n", exitCode: 1 },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.success).toBe(false);
    expect(result.passed).toBe(5);
    expect(result.failed).toBe(1);
  });

  test("non-zero exit + zero parsed failures + parsed passes → success: false (ADR 030)", async () => {
    // A secondary gate tripped (here: bun's coverage threshold) with a
    // clean suite — exit 1, zero failures. ADR 030 makes the exit code
    // authoritative: this is NOT success. The orchestrator reads the
    // non-zero exit relative to the cycle baseline (a green→red
    // transition is a regression; an already-red baseline triggers
    // climb-toward-green), so it still honors the project's own contract
    // without the runner needing to disable its gate. `passed > 0` here
    // marks the suite as having actually run (a climbable baseline), as
    // distinct from the crashed-before-reporting case below.
    const sandbox = makeMockSandbox({
      result: {
        stdout: "796 pass\n0 fail\nAll files | 73.91 |\nERROR: coverage below threshold\n",
        exitCode: 1,
      },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.success).toBe(false);
    expect(result.passed).toBe(796);
    expect(result.failed).toBe(0);
    expect(result.coverage).toBe(73.91);
  });

  test("non-zero exit + zero parsed passes → success: false (runner crashed before reporting)", async () => {
    // The runner exited non-zero without printing a recognizable
    // pass/fail summary. Could be a syntax error in a test file, a
    // missing dependency, or a runner crash. Treat as failure — we
    // have no evidence the suite actually ran.
    const sandbox = makeMockSandbox({
      result: {
        stdout: "",
        stderr: "error: Cannot find module 'foo'\n",
        exitCode: 1,
      },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.success).toBe(false);
    expect(result.passed).toBe(0);
    expect(result.failed).toBe(0);
  });

  test("timedOut: true yields success: false regardless of exit code", async () => {
    const sandbox = makeMockSandbox({
      result: { stdout: "", stderr: "", exitCode: null, timedOut: true },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
      timeoutMs: 100,
    });
    expect(result.success).toBe(false);
    expect(result.passed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.coverage).toBe(0);
  });

  test("omits the stderr separator when stderr is empty", async () => {
    const sandbox = makeMockSandbox({
      result: { stdout: "10 passed\n", stderr: "", exitCode: 0 },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.raw).toBe("10 passed\n");
    expect(result.passed).toBe(10);
  });

  test("propagates parsed coverage from the bun All-files line", async () => {
    const sandbox = makeMockSandbox({
      result: {
        stdout: "3 pass\nAll files          | 99.75 |\n",
        exitCode: 0,
      },
    });
    const result = await runTests({
      cwd: "/tmp/work",
      command: "bun test",
      sandbox,
    });
    expect(result.success).toBe(true);
    expect(result.coverage).toBe(99.75);
  });
});
