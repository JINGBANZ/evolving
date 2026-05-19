import { describe, expect, test } from "bun:test";
import {
  type MetricResultEvent,
  mergeScalarStats,
  runMetrics,
} from "../../../src/orchestrator/metrics-runner.js";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";
import type { Config } from "../../../src/schema/config.js";

interface MockOpts {
  /** Per-command lookup keyed by `entry.command`. */
  results?: Record<string, Partial<SandboxedSpawnResult>>;
  /** Throws on any spawn — used to assert "no spawn happened". */
  throwOnSpawn?: boolean;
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
      if (opts.throwOnSpawn) throw new Error("sandbox.spawn called unexpectedly");
      calls.push(spawnOpts);
      const override = opts.results?.[spawnOpts.command] ?? {};
      return { ...defaults, ...override };
    },
    violations: () => violations,
  };
}

function metrics(...entries: Array<[string, Config["metrics"][string]]>): Config["metrics"] {
  return Object.fromEntries(entries);
}

describe("runMetrics — sandbox.spawn integration", () => {
  test("captures the numeric stdout of each metric command", async () => {
    const sandbox = makeMockSandbox({
      results: {
        "node loc.js": { stdout: "1234\n" },
        "node lh.js": { stdout: "87.5\n" },
      },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(
        ["loc", { command: "node loc.js" }],
        ["lighthouse", { command: "node lh.js", direction: "higher" }],
      ),
      sandbox,
    });
    expect(result.loc).toBe(1234);
    expect(result.lighthouse).toBe(87.5);
    expect(sandbox.calls).toHaveLength(2);
    expect(sandbox.calls[0]).toEqual({
      cwd: "/tmp/work",
      command: "node loc.js",
      timeoutMs: 60_000,
    });
  });

  test("records null when the command exits non-zero", async () => {
    const sandbox = makeMockSandbox({
      results: { "node fail.js": { stdout: "12\n", exitCode: 1 } },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["x", { command: "node fail.js" }]),
      sandbox,
    });
    expect(result.x).toBeNull();
  });

  test("records null when the command prints non-numeric output", async () => {
    const sandbox = makeMockSandbox({
      results: { "node wat.js": { stdout: "seventeen\n" } },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["x", { command: "node wat.js" }]),
      sandbox,
    });
    expect(result.x).toBeNull();
  });

  test("records null when the command produces no stdout", async () => {
    const sandbox = makeMockSandbox({
      results: { "node silent.js": { stdout: "" } },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["x", { command: "node silent.js" }]),
      sandbox,
    });
    expect(result.x).toBeNull();
  });

  test("honors sampleEveryNCycles — null between samples, no spawn issued", async () => {
    const sandbox = makeMockSandbox({
      results: { "node v.js": { stdout: "42\n" } },
    });
    const cfg = metrics(["lh", { command: "node v.js", sampleEveryNCycles: 10 }]);

    const off = await runMetrics({ cwd: "/tmp/work", cycleNumber: 7, metrics: cfg, sandbox });
    expect(off.lh).toBeNull();
    expect(sandbox.calls).toHaveLength(0);

    const on = await runMetrics({ cwd: "/tmp/work", cycleNumber: 10, metrics: cfg, sandbox });
    expect(on.lh).toBe(42);
    expect(sandbox.calls).toHaveLength(1);
  });

  test("times out a hanging command and records null", async () => {
    const sandbox = makeMockSandbox({
      results: {
        "node hang.js": { stdout: "", exitCode: null, timedOut: true },
      },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["slow", { command: "node hang.js" }]),
      sandbox,
      timeoutMs: 100,
    });
    expect(result.slow).toBeNull();
    expect(sandbox.calls[0]?.timeoutMs).toBe(100);
  });

  test("onResult callback fires with reason `null` on success", async () => {
    const sandbox = makeMockSandbox({
      results: { "node n.js": { stdout: "7\n" } },
    });
    const events: MetricResultEvent[] = [];
    await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["loc", { command: "node n.js" }]),
      sandbox,
      onResult: (e) => events.push(e),
    });
    expect(events).toEqual([{ name: "loc", value: 7, reason: null }]);
  });

  test("onResult reasons distinguish each failure cause", async () => {
    const sandbox = makeMockSandbox({
      results: {
        "node fail.js": { stdout: "", exitCode: 1 },
        "node wat.js": { stdout: "seventeen\n" },
        "node silent.js": { stdout: "" },
        "node hang.js": { stdout: "", exitCode: null, timedOut: true },
      },
    });
    const events: MetricResultEvent[] = [];
    await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 5,
      metrics: metrics(
        ["nonzero", { command: "node fail.js" }],
        ["nonnumeric", { command: "node wat.js" }],
        ["empty", { command: "node silent.js" }],
        ["timeout", { command: "node hang.js" }],
        ["skipped", { command: "node wat.js", sampleEveryNCycles: 100 }],
      ),
      sandbox,
      timeoutMs: 100,
      onResult: (e) => events.push(e),
    });

    const byName = new Map(events.map((e) => [e.name, e.reason]));
    expect(byName.get("nonzero")).toBe("non-zero-exit");
    expect(byName.get("nonnumeric")).toBe("non-numeric-output");
    expect(byName.get("empty")).toBe("empty-output");
    expect(byName.get("timeout")).toBe("timeout");
    expect(byName.get("skipped")).toBe("skipped");
  });

  test("onResult callback failures do not crash the cycle", async () => {
    const sandbox = makeMockSandbox({
      results: { "node n.js": { stdout: "7\n" } },
    });
    const result = await runMetrics({
      cwd: "/tmp/work",
      cycleNumber: 1,
      metrics: metrics(["loc", { command: "node n.js" }]),
      sandbox,
      onResult: () => {
        throw new Error("logger blew up");
      },
    });
    // Value is still captured even though the logger threw.
    expect(result.loc).toBe(7);
  });

  test("sandbox spawn exceptions bubble up to the caller", async () => {
    const sandbox = makeMockSandbox({ throwOnSpawn: true });
    await expect(
      runMetrics({
        cwd: "/tmp/work",
        cycleNumber: 1,
        metrics: metrics(["x", { command: "node n.js" }]),
        sandbox,
      }),
    ).rejects.toThrow("sandbox.spawn called unexpectedly");
  });
});

describe("mergeScalarStats", () => {
  const m: Config["metrics"] = {
    loc: { command: "x" },
    lh: { command: "y", direction: "higher" },
    lint: { command: "z", direction: "lower" },
  };

  test("computes improved=true when higher-direction metric increased", () => {
    const out = mergeScalarStats({ loc: 100, lh: 80, lint: 5 }, { loc: 110, lh: 90, lint: 4 }, m);
    expect(out.lh).toEqual({ baseline: 80, postWork: 90, direction: "higher", improved: true });
    expect(out.lint).toEqual({ baseline: 5, postWork: 4, direction: "lower", improved: true });
  });

  test("computes improved=false on regression", () => {
    const out = mergeScalarStats({ loc: 100, lh: 80, lint: 5 }, { loc: 110, lh: 75, lint: 6 }, m);
    expect(out.lh.improved).toBe(false);
    expect(out.lint.improved).toBe(false);
  });

  test("improved is null when direction is missing (observational metric)", () => {
    const out = mergeScalarStats({ loc: 100, lh: 80, lint: 5 }, { loc: 110, lh: 90, lint: 4 }, m);
    expect(out.loc.improved).toBeNull();
    expect("direction" in out.loc).toBe(false);
  });

  test("improved is null when either endpoint is null", () => {
    const out = mergeScalarStats(
      { loc: null, lh: 80, lint: null },
      { loc: 110, lh: 90, lint: 4 },
      m,
    );
    expect(out.loc.improved).toBeNull();
    expect(out.lint.improved).toBeNull();
  });

  test("preserves nulls across both endpoints", () => {
    const out = mergeScalarStats(
      { loc: null, lh: null, lint: null },
      { loc: null, lh: null, lint: null },
      m,
    );
    expect(out.loc.baseline).toBeNull();
    expect(out.loc.postWork).toBeNull();
    expect(out.lh.improved).toBeNull();
  });

  test("uses === for equality (no improvement on flat directional metric)", () => {
    const out = mergeScalarStats({ loc: 100, lh: 80, lint: 5 }, { loc: 100, lh: 80, lint: 5 }, m);
    // 80 > 80 is false; lh.improved must be false, not null/true.
    expect(out.lh.improved).toBe(false);
    expect(out.lint.improved).toBe(false);
  });
});
