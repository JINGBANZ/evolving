import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanWorktree,
  getCurrentCommitHash,
  getDirtyPathsAtHead,
  resetToCommit,
} from "../../../src/git/checkpoint.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe("checkpoint primitives", () => {
  test("getCurrentCommitHash returns the HEAD sha", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.txt"), "x");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        const expected = git(repo, ["rev-parse", "HEAD"]);
        const hash = await getCurrentCommitHash(repo);
        expect(hash).toBe(expected);
        expect(hash.length).toBe(40);
      },
    );
  });

  test("resetToCommit hard-resets tracked files to the given hash", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.txt"), "v1");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "v1"]);
      },
      async (repo) => {
        const checkpoint = await getCurrentCommitHash(repo);
        // Modify and commit on top of the checkpoint.
        writeFileSync(join(repo, "a.txt"), "v2");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "v2"]);
        expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v2");

        await resetToCommit(repo, checkpoint);
        expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v1");
      },
    );
  });

  test("getDirtyPathsAtHead returns [] on a clean worktree", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.txt"), "x");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        const dirty = await getDirtyPathsAtHead(repo);
        expect(dirty).toEqual([]);
      },
    );
  });

  test("getDirtyPathsAtHead surfaces modified tracked files", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.txt"), "v1");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        writeFileSync(join(repo, "a.txt"), "v2");
        const dirty = await getDirtyPathsAtHead(repo);
        expect(dirty).toEqual([" M a.txt"]);
      },
    );
  });

  test("getDirtyPathsAtHead surfaces untracked files — the Worker under-staging trap", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "tracked.ts"), "export const a = 1;\n");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        // Simulate the bug: Worker writes a new file + modifies an existing
        // one, then runs `git commit -am` (only stages the modification).
        writeFileSync(join(repo, "tracked.ts"), "export const a = 2;\n");
        writeFileSync(join(repo, "new.ts"), "export const b = 1;\n");
        git(repo, ["commit", "-am", "under-staged"]);

        const dirty = await getDirtyPathsAtHead(repo);
        // Tracked modification is gone (got committed), but the new file is
        // still floating around as untracked. This is exactly the state the
        // orchestrator's post-Worker assertion catches.
        expect(dirty).toEqual(["?? new.ts"]);
      },
    );
  });

  test("getDirtyPathsAtHead ignores gitignored paths", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, ".gitignore"), ".evolving/\nnode_modules/\n");
        writeFileSync(join(repo, "tracked.txt"), "v1");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        const fs = await import("node:fs");
        fs.mkdirSync(join(repo, ".evolving", "runs"), { recursive: true });
        writeFileSync(join(repo, ".evolving", "runs", "log.jsonl"), "{}\n");
        fs.mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
        writeFileSync(join(repo, "node_modules", "x", "index.js"), "");

        const dirty = await getDirtyPathsAtHead(repo);
        expect(dirty).toEqual([]);
      },
    );
  });

  test("resetToCommit preserves untracked (gitignored) files — no `git clean`", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "tracked.txt"), "v1");
        writeFileSync(join(repo, ".gitignore"), "scratch/\n");
        git(repo, ["add", "tracked.txt", ".gitignore"]);
        git(repo, ["commit", "-m", "init"]);
      },
      async (repo) => {
        const checkpoint = await getCurrentCommitHash(repo);
        // User-side scratch lives outside tracked paths.
        const scratchPath = join(repo, "scratch");
        const fs = await import("node:fs");
        fs.mkdirSync(scratchPath);
        writeFileSync(join(scratchPath, "notes.md"), "user notes");

        // Worker pretends to make a tracked change + commit, then we reset.
        writeFileSync(join(repo, "tracked.txt"), "v2");
        git(repo, ["add", "tracked.txt"]);
        git(repo, ["commit", "-m", "worker change"]);

        await resetToCommit(repo, checkpoint);

        // Tracked rolled back, untracked scratch still there.
        expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("v1");
        expect(existsSync(join(scratchPath, "notes.md"))).toBe(true);
        expect(readFileSync(join(scratchPath, "notes.md"), "utf8")).toBe("user notes");
      },
    );
  });

  test("cleanWorktree removes untracked-but-trackable files (orphans)", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "tracked.txt"), "v1");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        const fs = await import("node:fs");
        // An orphan: an untracked file a prior Worker created but never committed.
        writeFileSync(join(repo, "orphan.ts"), "export const x = 1;");
        fs.mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(join(repo, "src", "orphan-nested.ts"), "");
        expect((await getDirtyPathsAtHead(repo)).length).toBeGreaterThan(0);

        await cleanWorktree(repo);

        expect(existsSync(join(repo, "orphan.ts"))).toBe(false);
        expect(existsSync(join(repo, "src", "orphan-nested.ts"))).toBe(false);
        // Tracked file untouched; tree is now clean.
        expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("v1");
        expect(await getDirtyPathsAtHead(repo)).toEqual([]);
      },
    );
  });

  test("cleanWorktree preserves gitignored paths (no -x)", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, ".gitignore"), ".evolving/\nnode_modules/\n");
        writeFileSync(join(repo, "tracked.txt"), "v1");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "first"]);
      },
      async (repo) => {
        const fs = await import("node:fs");
        fs.mkdirSync(join(repo, ".evolving", "runs"), { recursive: true });
        writeFileSync(join(repo, ".evolving", "runs", "log.jsonl"), "{}\n");
        fs.mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
        writeFileSync(join(repo, "node_modules", "x", "index.js"), "");
        writeFileSync(join(repo, "orphan.ts"), "x");

        await cleanWorktree(repo);

        // Gitignored agent state + deps survive; only the orphan is wiped.
        expect(existsSync(join(repo, ".evolving", "runs", "log.jsonl"))).toBe(true);
        expect(existsSync(join(repo, "node_modules", "x", "index.js"))).toBe(true);
        expect(existsSync(join(repo, "orphan.ts"))).toBe(false);
      },
    );
  });
});
