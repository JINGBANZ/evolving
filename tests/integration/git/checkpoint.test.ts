import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentCommitHash, resetToCommit } from "../../../src/git/checkpoint.js";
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
});
