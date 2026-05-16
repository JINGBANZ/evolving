import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listCommand, type RunListRecord, renderRunsList } from "../../../src/cli/list.js";
import { addWorktree } from "../../../src/git/worktree.js";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";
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

const emptyDiff = {
  codeFilesChanged: [],
  testFilesChanged: [],
  codeLinesAdded: 0,
  codeLinesRemoved: 0,
  testLinesAdded: 0,
  testLinesRemoved: 0,
  assertionsAdded: 0,
  assertionsRemoved: 0,
  testsDeleted: 0,
};

function keepEntry(cycle: number, task: string, violations?: number): CycleEntry {
  const e: CycleEntry = {
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
    status: "keep",
    duration_s: 60,
    tokens: { scout: 100, worker: 800, gatekeeper: 100 },
    commit: `abc${cycle}`,
    task,
    description: `did ${task}`,
    diffStats: emptyDiff,
    learnings: "n/a",
  };
  if (violations !== undefined) {
    e.violations = { total: violations, topDeniedPaths: [] };
  }
  return e;
}

function writeLog(logPath: string, entries: CycleEntry[]): void {
  mkdirSync(join(logPath, ".."), { recursive: true });
  const body = entries.map((e) => `${JSON.stringify(e)}\n`).join("");
  writeFileSync(logPath, body);
}

async function setupBase(repo: string): Promise<void> {
  writeFileSync(join(repo, "a.txt"), "x");
  const { spawnSync } = await import("node:child_process");
  const env = sanitizedGitEnv();
  spawnSync("git", ["add", "."], { cwd: repo, env });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, env });
}

describe("listCommand", () => {
  test("prints the empty-runs message when no runs exist", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const { io, lines } = captureIO();
      const r = await listCommand({ cwd: repo }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("no runs yet");
    });
  });

  test("auto-cleans an orphan run dir (no lock, no worktree)", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "deadbeef";
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(join(paths.runDir, "marker"), "x");

      const { io, lines } = captureIO();
      const r = await listCommand({ cwd: repo }, io);
      expect(r.kind).toBe("ok");
      expect(existsSync(paths.runDir)).toBe(false);
      expect(stderr.some((l) => l.includes(`cleaned orphan run ${runId}`))).toBe(true);
      // After cleanup nothing remains, so the empty message is shown.
      expect(lines.join("\n")).toContain("no runs yet");
    });
  });

  test("does NOT clean an orphan-shaped dir when a live lock is present", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "abc12345";
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      // Live lock referencing our own PID.
      const lock = { pid: process.pid, startedAt: "2026-01-01T00:00:00Z", runId };
      writeFileSync(paths.lockFile, `${JSON.stringify(lock)}\n`);

      const { io, lines } = captureIO();
      await listCommand({ cwd: repo }, io);
      expect(existsSync(paths.runDir)).toBe(true);
      expect(stderr.some((l) => l.includes("cleaned orphan"))).toBe(false);
      const out = lines.join("\n");
      expect(out).toContain(runId);
      expect(out).toContain(`live (PID ${process.pid})`);
    });
  });

  test("does NOT clean an orphan-shaped dir when a worktree is registered", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "11112222";
      // addWorktree creates the worktree AND a per-run branch in git's
      // registry; the run-dir itself is created independently.
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });

      const { io, lines } = captureIO();
      await listCommand({ cwd: repo }, io);
      expect(existsSync(paths.runDir)).toBe(true);
      expect(stderr.some((l) => l.includes("cleaned orphan"))).toBe(false);
      const out = lines.join("\n");
      expect(out).toContain(runId);
      // Branch HEAD truncated to 7 hex chars.
      expect(out).toMatch(/[0-9a-f]{7}/);
    });
  });

  test("renders mixed lock states + label + last-cycle status + violations", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      // Run A: live lock + worktree + label + log entry with violations.
      const runA = "aaaa1111";
      await addWorktree({ repoRoot: repo, runId: runA, baseBranch: "main" });
      const pathsA = resolveRunPaths(repo, runA);
      mkdirSync(pathsA.runDir, { recursive: true });
      writeFileSync(pathsA.labelFile, "perf\n");
      const lockA = { pid: process.pid, startedAt: "2026-01-01T00:00:00Z", runId: runA };
      writeFileSync(pathsA.lockFile, `${JSON.stringify(lockA)}\n`);
      writeLog(pathsA.logFile, [keepEntry(1, "first"), keepEntry(2, "second", 3)]);

      // Run B: stale lock (clearly nonexistent PID) + worktree present →
      // kept alive; lock state surfaces as "stale" so the user can see the
      // crashed process needs a manual `evolving uninstall`.
      const runB = "bbbb2222";
      await addWorktree({ repoRoot: repo, runId: runB, baseBranch: "main" });
      const pathsB = resolveRunPaths(repo, runB);
      mkdirSync(pathsB.runDir, { recursive: true });
      const lockB = { pid: 2_147_483_646, startedAt: "2026-01-01T00:00:00Z", runId: runB };
      writeFileSync(pathsB.lockFile, `${JSON.stringify(lockB)}\n`);

      const { io, lines } = captureIO();
      await listCommand({ cwd: repo }, io);
      const out = lines.join("\n");
      expect(out).toContain("RunId");
      expect(out).toContain("Label");
      expect(out).toContain("Lock");
      expect(out).toContain("Branch HEAD");
      expect(out).toContain("Last cycle");
      expect(out).toContain("Violations");
      expect(out).toContain(runA);
      expect(out).toContain("perf");
      expect(out).toContain(`live (PID ${process.pid})`);
      expect(out).toContain("keep");
      // Violations column shows the most recent cycle's count.
      expect(out).toMatch(/\b3\b/);
      expect(out).toContain(runB);
      expect(out).toContain("stale");
    });
  });

  test("auto-cleans an orphan with a stale lock and no worktree", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "5ta1e000";
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      const stale = { pid: 2_147_483_646, startedAt: "2026-01-01T00:00:00Z", runId };
      writeFileSync(paths.lockFile, `${JSON.stringify(stale)}\n`);

      const { io, lines } = captureIO();
      await listCommand({ cwd: repo }, io);
      expect(existsSync(paths.runDir)).toBe(false);
      expect(stderr.some((l) => l.includes(`cleaned orphan run ${runId}`))).toBe(true);
      expect(lines.join("\n")).toContain("no runs yet");
    });
  });

  test("missing log + missing violations render as em-dashes", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "ccccdddd";
      await addWorktree({ repoRoot: repo, runId, baseBranch: "main" });
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      // No lock, no log file. Worktree presence keeps the run alive.

      const { io, lines } = captureIO();
      await listCommand({ cwd: repo }, io);
      const out = lines.join("\n");
      expect(out).toContain(runId);
      expect(out).toContain("—");
    });
  });
});

describe("renderRunsList", () => {
  test("renders all six columns with proper padding", () => {
    const records: RunListRecord[] = [
      {
        runId: "abcd1234",
        label: "perf",
        lock: { kind: "live", pid: 4242 },
        head: "abcdef0123456789",
        lastCycle: "keep",
        violations: 5,
      },
    ];
    const out = renderRunsList(records);
    const linesOut = out.split("\n");
    expect(linesOut[0]).toContain("RunId");
    expect(linesOut[0]).toContain("Label");
    expect(linesOut[0]).toContain("Lock");
    expect(linesOut[0]).toContain("Branch HEAD");
    expect(linesOut[0]).toContain("Last cycle");
    expect(linesOut[0]).toContain("Violations");
    expect(linesOut[1]).toMatch(/^-+/);
    expect(linesOut[2]).toContain("abcd1234");
    expect(linesOut[2]).toContain("perf");
    expect(linesOut[2]).toContain("live (PID 4242)");
    // HEAD truncated to 7 chars.
    expect(linesOut[2]).toContain("abcdef0");
    expect(linesOut[2]).not.toContain("abcdef01");
    expect(linesOut[2]).toContain("keep");
    expect(linesOut[2]).toMatch(/\b5\b/);
  });

  test("renders em-dashes for missing optional fields and `stale` / `none` lock states", () => {
    const records: RunListRecord[] = [
      {
        runId: "11111111",
        label: undefined,
        lock: { kind: "stale" },
        head: undefined,
        lastCycle: undefined,
        violations: undefined,
      },
      {
        runId: "22222222",
        label: undefined,
        lock: { kind: "none" },
        head: undefined,
        lastCycle: undefined,
        violations: undefined,
      },
    ];
    const out = renderRunsList(records);
    expect(out).toContain("stale");
    expect(out).toContain("—");
    // Two body rows.
    expect(out.split("\n")).toHaveLength(4);
  });
});
