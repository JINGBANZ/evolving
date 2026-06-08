import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";

describe("resolveRunPaths", () => {
  const userRepoRoot = "/repo";
  const runId = "deadbeef";

  test("returns the userRepoRoot and runId verbatim", () => {
    const p = resolveRunPaths(userRepoRoot, runId);
    expect(p.userRepoRoot).toBe(userRepoRoot);
    expect(p.runId).toBe(runId);
  });

  test("per-run paths live under .evolving/runs/<runId>/", () => {
    const p = resolveRunPaths(userRepoRoot, runId);
    const runDir = join(userRepoRoot, ".evolving", "runs", runId);
    expect(p.runDir).toBe(runDir);
    expect(p.lockFile).toBe(join(runDir, "lock"));
    expect(p.logFile).toBe(join(runDir, "log.jsonl"));
    expect(p.labelFile).toBe(join(runDir, "label"));
    expect(p.lastInstall).toBe(join(runDir, "last-install"));
    expect(p.violationsDir).toBe(join(runDir, "violations"));
  });

  test("worktree lives under .evolving/worktrees/<runId>/", () => {
    const p = resolveRunPaths(userRepoRoot, runId);
    expect(p.worktreeDir).toBe(join(userRepoRoot, ".evolving", "worktrees", runId));
  });

  test("shared dirs (prompts, skills, retrospectives) are run-independent under .evolving/", () => {
    const p = resolveRunPaths(userRepoRoot, runId);
    expect(p.promptsDir).toBe(join(userRepoRoot, ".evolving", "prompts"));
    expect(p.skillsDir).toBe(join(userRepoRoot, ".evolving", "skills"));
    expect(p.retrospectivesDir).toBe(join(userRepoRoot, ".evolving", "retrospectives"));
  });

  test("shared dirs do not depend on runId", () => {
    const a = resolveRunPaths(userRepoRoot, "aaaaaaaa");
    const b = resolveRunPaths(userRepoRoot, "bbbbbbbb");
    expect(a.promptsDir).toBe(b.promptsDir);
    expect(a.skillsDir).toBe(b.skillsDir);
    expect(a.retrospectivesDir).toBe(b.retrospectivesDir);
  });

  test("per-run paths for distinct runIds never collide", () => {
    const a = resolveRunPaths(userRepoRoot, "aaaaaaaa");
    const b = resolveRunPaths(userRepoRoot, "bbbbbbbb");
    const perRunKeys = [
      "runDir",
      "lockFile",
      "logFile",
      "labelFile",
      "lastInstall",
      "violationsDir",
      "worktreeDir",
    ] as const;
    for (const key of perRunKeys) {
      expect(a[key]).not.toBe(b[key]);
    }
  });
});
