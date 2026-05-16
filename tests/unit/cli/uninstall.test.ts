import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uninstallCommand } from "../../../src/cli/uninstall.js";
import { addWorktree, listEvolvingWorktrees } from "../../../src/git/worktree.js";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const originalConsoleError = console.error;
let stderr: string[] = [];

beforeEach(() => {
  stderr = [];
  console.error = (msg?: unknown) => {
    stderr.push(String(msg));
  };
});

afterEach(() => {
  console.error = originalConsoleError;
});

async function setupBase(repo: string): Promise<void> {
  writeFileSync(join(repo, "a.txt"), "x");
  const env = sanitizedGitEnv();
  spawnSync("git", ["add", "."], { cwd: repo, env });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, env });
}

function branchExists(repo: string, branch: string): boolean {
  const r = spawnSync("git", ["show-ref", "--verify", `refs/heads/${branch}`], {
    cwd: repo,
    stdio: "pipe",
  });
  return r.status === 0;
}

describe("uninstallCommand", () => {
  test("refuses when run holds a live lock", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "aaaa1111";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      const lock = { pid: process.pid, startedAt: "2026-01-01T00:00:00Z", runId };
      writeFileSync(paths.lockFile, `${JSON.stringify(lock)}\n`);

      const { io } = captureIO();
      const r = await uninstallCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("lock-held");
      if (r.kind === "lock-held") {
        expect(r.reason).toContain(runId);
        expect(r.reason).toContain(String(process.pid));
      }
      // Worktree and run dir must remain.
      expect(existsSync(paths.runDir)).toBe(true);
      expect(existsSync(paths.worktreeDir)).toBe(true);
      expect(branchExists(repo, `evolving/${runId}`)).toBe(true);
    });
  });

  test("proceeds when only a stale lock exists", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "bbbb2222";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      const lock = { pid: 2_147_483_646, startedAt: "2026-01-01T00:00:00Z", runId };
      writeFileSync(paths.lockFile, `${JSON.stringify(lock)}\n`);

      const { io, lines } = captureIO();
      const r = await uninstallCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      expect(existsSync(paths.runDir)).toBe(false);
      expect(existsSync(paths.worktreeDir)).toBe(false);
      expect(branchExists(repo, `evolving/${runId}`)).toBe(false);
      expect(lines.join("\n")).toContain(`uninstalled run ${runId}`);
    });
  });

  test("returns run-not-found when --run does not match any run", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const { io } = captureIO();
      const r = await uninstallCommand({ cwd: repo, run: "deadbeef" }, io);
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") {
        expect(r.reason).toContain("deadbeef");
      }
    });
  });

  test("returns run-ambiguous when multiple runs and no selector", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const idA = "aaaa3333";
      const idB = "bbbb4444";
      await addWorktree({ repoRoot: repo, runId: idA, baseBranch: "main" });
      await addWorktree({ repoRoot: repo, runId: idB, baseBranch: "main" });
      mkdirSync(resolveRunPaths(repo, idA).runDir, { recursive: true });
      mkdirSync(resolveRunPaths(repo, idB).runDir, { recursive: true });

      const { io, lines } = captureIO();
      const r = await uninstallCommand({ cwd: repo }, io);
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        expect(r.runs.length).toBe(2);
        expect(r.reason).toContain(idA);
        expect(r.reason).toContain(idB);
      }
      // Reason printed too.
      expect(lines.join("\n")).toContain(idA);
    });
  });

  test("happy path: removes worktree, branch, and run dir", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "cccc5555";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(paths.logFile, '{"cycle":1}\n');

      const { io, lines } = captureIO();
      const r = await uninstallCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.runId).toBe(runId);

      expect(existsSync(paths.runDir)).toBe(false);
      expect(existsSync(paths.worktreeDir)).toBe(false);
      expect(branchExists(repo, `evolving/${runId}`)).toBe(false);

      const remaining = await listEvolvingWorktrees(repo);
      expect(remaining.find((w) => w.runId === runId)).toBeUndefined();

      expect(lines.join("\n")).toContain(`uninstalled run ${runId}`);
    });
  });

  test("resolves run by --label", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "dddd6666";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(paths.labelFile, "perf\n");

      const { io } = captureIO();
      const r = await uninstallCommand({ cwd: repo, label: "perf" }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.runId).toBe(runId);
      expect(existsSync(paths.runDir)).toBe(false);
    });
  });

  test("idempotent re-run returns run-not-found cleanly", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "eeee7777";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });

      const { io: io1 } = captureIO();
      const r1 = await uninstallCommand({ cwd: repo, run: runId }, io1);
      expect(r1.kind).toBe("ok");

      const { io: io2 } = captureIO();
      const r2 = await uninstallCommand({ cwd: repo, run: runId }, io2);
      expect(r2.kind).toBe("run-not-found");
    });
  });
});
