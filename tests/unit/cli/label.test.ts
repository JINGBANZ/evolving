import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { labelCommand } from "../../../src/cli/label.js";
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

function makeRunDir(repo: string, runId: string): string {
  const paths = resolveRunPaths(repo, runId);
  mkdirSync(paths.runDir, { recursive: true });
  return paths.runDir;
}

describe("labelCommand", () => {
  test("writes a new label to runs/<id>/label", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "aaaa1111";
      makeRunDir(repo, runId);
      const paths = resolveRunPaths(repo, runId);

      const { io, lines } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "perf" }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") {
        expect(r.runId).toBe(runId);
        expect(r.cleared).toBe(false);
      }
      expect(readFileSync(paths.labelFile, "utf8")).toBe("perf\n");
      expect(lines.join("\n")).toContain(`labeled run ${runId} as 'perf'`);
    });
  });

  test("overwrites an existing label", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "bbbb2222";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);
      writeFileSync(paths.labelFile, "old\n");

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "new" }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cleared).toBe(false);
      expect(readFileSync(paths.labelFile, "utf8")).toBe("new\n");
    });
  });

  test("self-overwrite with the same label is allowed", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "cccc3333";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);
      writeFileSync(paths.labelFile, "perf\n");

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "perf" }, io);
      expect(r.kind).toBe("ok");
      expect(readFileSync(paths.labelFile, "utf8")).toBe("perf\n");
    });
  });

  test("clears the label when name is empty", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "dddd4444";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);
      writeFileSync(paths.labelFile, "old\n");

      const { io, lines } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "" }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cleared).toBe(true);
      expect(existsSync(paths.labelFile)).toBe(false);
      expect(lines.join("\n")).toContain(`cleared label for run ${runId}`);
    });
  });

  test("clears the label when name is whitespace-only", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "eeee5555";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);
      writeFileSync(paths.labelFile, "old\n");

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "   " }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cleared).toBe(true);
      expect(existsSync(paths.labelFile)).toBe(false);
    });
  });

  test("clearing when no label file exists is a no-op success", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "ffff6666";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "" }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cleared).toBe(true);
      expect(existsSync(paths.labelFile)).toBe(false);
    });
  });

  test("returns label-conflict when another run holds the same label", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const idA = "1111aaaa";
      const idB = "2222bbbb";
      const pathsA = resolveRunPaths(repo, idA);
      makeRunDir(repo, idA);
      makeRunDir(repo, idB);
      writeFileSync(pathsA.labelFile, "perf\n");

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId: idB, name: "perf" }, io);
      expect(r.kind).toBe("label-conflict");
      if (r.kind === "label-conflict") {
        expect(r.heldBy.runId).toBe(idA);
        expect(r.reason).toContain("perf");
        expect(r.reason).toContain(idA);
      }
      // The target run's label file must remain unset.
      expect(existsSync(resolveRunPaths(repo, idB).labelFile)).toBe(false);
    });
  });

  test("returns run-not-found when runId does not match any run", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId: "deadbeef", name: "perf" }, io);
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") {
        expect(r.reason).toContain("deadbeef");
      }
    });
  });

  test("returns run-not-found even when clearing a missing run", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId: "deadbeef", name: "" }, io);
      expect(r.kind).toBe("run-not-found");
    });
  });

  test("rejects labels containing newline", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "3333cccc";
      makeRunDir(repo, runId);

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "bad\nname" }, io);
      expect(r.kind).toBe("invalid-label");
      if (r.kind === "invalid-label") {
        expect(r.reason).toContain("newline");
      }
    });
  });

  test("rejects labels containing carriage return", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "4444dddd";
      makeRunDir(repo, runId);

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "bad\rname" }, io);
      expect(r.kind).toBe("invalid-label");
    });
  });

  test("trims surrounding whitespace before writing", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "5555eeee";
      const paths = resolveRunPaths(repo, runId);
      makeRunDir(repo, runId);

      const { io } = captureIO();
      const r = await labelCommand({ cwd: repo, runId, name: "  perf  " }, io);
      expect(r.kind).toBe("ok");
      expect(readFileSync(paths.labelFile, "utf8")).toBe("perf\n");
    });
  });
});
