import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MetricResultEvent,
  mergeScalarStats,
  runMetrics,
} from "../../../src/orchestrator/metrics-runner.js";
import type { Config } from "../../../src/schema/config.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-metrics-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function metrics(...entries: Array<[string, Config["metrics"][string]]>): Config["metrics"] {
  return Object.fromEntries(entries);
}

describe("runMetrics", () => {
  test("captures the numeric stdout of each metric command", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "loc.js"), "console.log(1234)");
      writeFileSync(join(dir, "lh.js"), "console.log(87.5)");
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(
          ["loc", { command: "node loc.js" }],
          ["lighthouse", { command: "node lh.js", direction: "higher" }],
        ),
      });
      expect(result.loc).toBe(1234);
      expect(result.lighthouse).toBe(87.5);
    });
  });

  test("records null when the command exits non-zero", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "fail.js"), "process.exit(1)");
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["x", { command: "node fail.js" }]),
      });
      expect(result.x).toBeNull();
    });
  });

  test("records null when the command prints non-numeric output", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "wat.js"), "console.log('seventeen')");
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["x", { command: "node wat.js" }]),
      });
      expect(result.x).toBeNull();
    });
  });

  test("records null when the command produces no stdout", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "silent.js"), "");
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["x", { command: "node silent.js" }]),
      });
      expect(result.x).toBeNull();
    });
  });

  test("rejects compound metric commands by recording null (no spawn)", async () => {
    await withTempDir(async (dir) => {
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["bad", { command: "echo ok && rm /" }]),
      });
      expect(result.bad).toBeNull();
    });
  });

  test("honors sampleEveryNCycles — null between samples", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "v.js"), "console.log(42)");
      const cfg = metrics(["lh", { command: "node v.js", sampleEveryNCycles: 10 }]);

      const off = await runMetrics({ cwd: dir, cycleNumber: 7, metrics: cfg });
      expect(off.lh).toBeNull();

      const on = await runMetrics({ cwd: dir, cycleNumber: 10, metrics: cfg });
      expect(on.lh).toBe(42);
    });
  });

  test("times out a hanging command and records null", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "hang.js"), "setInterval(() => {}, 1000)");
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["slow", { command: "node hang.js" }]),
        timeoutMs: 100,
      });
      expect(result.slow).toBeNull();
    });
  });

  test("spawn error (program missing) yields null without crashing", async () => {
    await withTempDir(async (dir) => {
      const result = await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["x", { command: "evolving-nonexistent-program-xyz" }]),
      });
      expect(result.x).toBeNull();
    });
  });

  test("onResult callback fires with reason `null` on success", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "n.js"), "console.log(7)");
      const events: MetricResultEvent[] = [];
      await runMetrics({
        cwd: dir,
        cycleNumber: 1,
        metrics: metrics(["loc", { command: "node n.js" }]),
        onResult: (e) => events.push(e),
      });
      expect(events).toEqual([{ name: "loc", value: 7, reason: null }]);
    });
  });

  test("onResult reasons distinguish each failure cause", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "fail.js"), "process.exit(1)");
      writeFileSync(join(dir, "wat.js"), "console.log('seventeen')");
      writeFileSync(join(dir, "silent.js"), "");
      writeFileSync(join(dir, "hang.js"), "setInterval(() => {}, 1000)");

      const events: MetricResultEvent[] = [];
      await runMetrics({
        cwd: dir,
        cycleNumber: 5,
        metrics: metrics(
          ["compound", { command: "echo ok && rm /" }],
          ["nonzero", { command: "node fail.js" }],
          ["nonnumeric", { command: "node wat.js" }],
          ["empty", { command: "node silent.js" }],
          ["timeout", { command: "node hang.js" }],
          ["spawn", { command: "evolving-nonexistent-program-xyz" }],
          ["skipped", { command: "node wat.js", sampleEveryNCycles: 100 }],
        ),
        timeoutMs: 100,
        onResult: (e) => events.push(e),
      });

      const byName = new Map(events.map((e) => [e.name, e.reason]));
      expect(byName.get("compound")).toBe("compound-rejection");
      expect(byName.get("nonzero")).toBe("non-zero-exit");
      expect(byName.get("nonnumeric")).toBe("non-numeric-output");
      expect(byName.get("empty")).toBe("empty-output");
      expect(byName.get("timeout")).toBe("timeout");
      expect(byName.get("spawn")).toBe("spawn-error");
      expect(byName.get("skipped")).toBe("skipped");
    });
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
