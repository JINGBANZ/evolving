import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRunByLabel, listRuns, resolveRun } from "../../../src/persistence/run-registry.js";

/**
 * Plant a run-dir on disk that mirrors the `<userRepoRoot>/.evolving/runs/<runId>/`
 * layout. Optionally writes a `label` file. No other run artefacts are
 * needed — the registry only inspects directory entries and the label file.
 */
function plantRun(userRepoRoot: string, runId: string, label?: string): void {
  const runDir = join(userRepoRoot, ".evolving", "runs", runId);
  mkdirSync(runDir, { recursive: true });
  if (label !== undefined) {
    writeFileSync(join(runDir, "label"), label);
  }
}

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-registry-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("listRuns", () => {
  test("returns empty array when .evolving/runs does not exist", async () => {
    await withTempDir(async (dir) => {
      const runs = await listRuns(dir);
      expect(runs).toEqual([]);
    });
  });

  test("returns empty array when .evolving/runs is empty", async () => {
    await withTempDir(async (dir) => {
      mkdirSync(join(dir, ".evolving", "runs"), { recursive: true });
      const runs = await listRuns(dir);
      expect(runs).toEqual([]);
    });
  });

  test("enumerates a single run dir", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "abc12345");
      const runs = await listRuns(dir);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe("abc12345");
      expect(runs[0]?.label).toBeUndefined();
      expect(runs[0]?.runDir).toBe(join(dir, ".evolving", "runs", "abc12345"));
    });
  });

  test("enumerates multiple run dirs and reads labels when present", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      plantRun(dir, "bbbbbbbb");
      plantRun(dir, "cccccccc", "experiment-2");

      const runs = await listRuns(dir);
      expect(runs).toHaveLength(3);

      const byId = new Map(runs.map((r) => [r.runId, r]));
      expect(byId.get("aaaaaaaa")?.label).toBe("perf");
      expect(byId.get("bbbbbbbb")?.label).toBeUndefined();
      expect(byId.get("cccccccc")?.label).toBe("experiment-2");
    });
  });

  test("ignores stray files at the runs/ root (only directories are runs)", async () => {
    await withTempDir(async (dir) => {
      const runsDir = join(dir, ".evolving", "runs");
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(join(runsDir, "stray.txt"), "not a run dir");
      plantRun(dir, "deadbeef");

      const runs = await listRuns(dir);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe("deadbeef");
    });
  });

  test("trims surrounding whitespace/newlines from the label file", async () => {
    await withTempDir(async (dir) => {
      const runId = "f00ff00f";
      const runDir = join(dir, ".evolving", "runs", runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "label"), "  perf-experiment\n");

      const runs = await listRuns(dir);
      expect(runs[0]?.label).toBe("perf-experiment");
    });
  });
});

describe("findRunByLabel", () => {
  test("returns null when .evolving/runs does not exist", async () => {
    await withTempDir(async (dir) => {
      expect(await findRunByLabel(dir, "perf")).toBeNull();
    });
  });

  test("returns null when no run matches the label", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      expect(await findRunByLabel(dir, "missing")).toBeNull();
    });
  });

  test("returns the matching run when label is unique", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      plantRun(dir, "bbbbbbbb", "other");
      const found = await findRunByLabel(dir, "perf");
      expect(found?.runId).toBe("aaaaaaaa");
      expect(found?.label).toBe("perf");
    });
  });

  test("ignores unlabeled runs", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa");
      plantRun(dir, "bbbbbbbb", "perf");
      const found = await findRunByLabel(dir, "perf");
      expect(found?.runId).toBe("bbbbbbbb");
    });
  });
});

describe("resolveRun", () => {
  test("auto-resolves when neither selector is provided and exactly one run exists", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "onlyrun1");
      const result = await resolveRun({ userRepoRoot: dir });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.run.runId).toBe("onlyrun1");
      }
    });
  });

  test("returns not-found when neither selector is provided and no runs exist", async () => {
    await withTempDir(async (dir) => {
      const result = await resolveRun({ userRepoRoot: dir });
      expect(result.kind).toBe("not-found");
      if (result.kind === "not-found") {
        expect(result.reason).toContain("no runs");
      }
    });
  });

  test("returns ambiguous with the full run list when 2+ runs and no selector", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      plantRun(dir, "bbbbbbbb");
      const result = await resolveRun({ userRepoRoot: dir });
      expect(result.kind).toBe("ambiguous");
      if (result.kind === "ambiguous") {
        expect(result.runs).toHaveLength(2);
        const ids = result.runs.map((r) => r.runId).sort();
        expect(ids).toEqual(["aaaaaaaa", "bbbbbbbb"]);
      }
    });
  });

  test("resolves by runId when only runId is provided", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      plantRun(dir, "bbbbbbbb");
      const result = await resolveRun({ userRepoRoot: dir, runId: "bbbbbbbb" });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.run.runId).toBe("bbbbbbbb");
        expect(result.run.label).toBeUndefined();
      }
    });
  });

  test("returns not-found when runId is provided but no such run exists", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa");
      const result = await resolveRun({ userRepoRoot: dir, runId: "missing0" });
      expect(result.kind).toBe("not-found");
      if (result.kind === "not-found") {
        expect(result.reason).toContain("missing0");
      }
    });
  });

  test("resolves by label when only label is provided", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      plantRun(dir, "bbbbbbbb", "other");
      const result = await resolveRun({ userRepoRoot: dir, label: "other" });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.run.runId).toBe("bbbbbbbb");
      }
    });
  });

  test("returns not-found when label is provided but no such labeled run exists", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      const result = await resolveRun({ userRepoRoot: dir, label: "ghost" });
      expect(result.kind).toBe("not-found");
      if (result.kind === "not-found") {
        expect(result.reason).toContain("ghost");
      }
    });
  });

  test("returns not-found when both runId and label are provided (selectors are mutually exclusive)", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa", "perf");
      const result = await resolveRun({
        userRepoRoot: dir,
        runId: "aaaaaaaa",
        label: "perf",
      });
      expect(result.kind).toBe("not-found");
      if (result.kind === "not-found") {
        expect(result.reason).toContain("only one");
      }
    });
  });
});
