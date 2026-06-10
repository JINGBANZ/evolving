import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRuns, resolveRun } from "../../../src/persistence/run-registry.js";

/**
 * Plant a run-dir on disk that mirrors the `<userRepoRoot>/.evolving/runs/<runId>/`
 * layout. No other run artefacts are needed — the registry only inspects
 * directory entries.
 */
function plantRun(userRepoRoot: string, runId: string): void {
  const runDir = join(userRepoRoot, ".evolving", "runs", runId);
  mkdirSync(runDir, { recursive: true });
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
      expect(runs[0]?.runDir).toBe(join(dir, ".evolving", "runs", "abc12345"));
    });
  });

  test("enumerates multiple run dirs", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa");
      plantRun(dir, "bbbbbbbb");
      plantRun(dir, "cccccccc");

      const runs = await listRuns(dir);
      expect(runs).toHaveLength(3);

      const ids = runs.map((r) => r.runId).sort();
      expect(ids).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc"]);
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
});

describe("resolveRun", () => {
  test("auto-resolves when no selector is provided and exactly one run exists", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "onlyrun1");
      const result = await resolveRun({ userRepoRoot: dir });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.run.runId).toBe("onlyrun1");
      }
    });
  });

  test("returns not-found when no selector is provided and no runs exist", async () => {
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
      plantRun(dir, "aaaaaaaa");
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

  test("resolves by runId when runId is provided", async () => {
    await withTempDir(async (dir) => {
      plantRun(dir, "aaaaaaaa");
      plantRun(dir, "bbbbbbbb");
      const result = await resolveRun({ userRepoRoot: dir, runId: "bbbbbbbb" });
      expect(result.kind).toBe("ok");
      if (result.kind === "ok") {
        expect(result.run.runId).toBe("bbbbbbbb");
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
});
