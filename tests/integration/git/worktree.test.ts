import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addWorktree,
  BareRepoPlantError,
  listEvolvingWorktrees,
  removeWorktree,
  scrubBareRepoPlants,
} from "../../../src/git/worktree.js";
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

async function commitInitial(repo: string): Promise<void> {
  writeFileSync(join(repo, "a.txt"), "x");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
}

describe("addWorktree", () => {
  test("creates a worktree at .evolving/worktrees/<runId> on branch evolving/<runId>", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "abc123",
        baseBranch: "main",
      });
      expect(worktreeRoot).toBe(join(repo, ".evolving", "worktrees", "abc123"));
      expect(existsSync(worktreeRoot)).toBe(true);
      // The worktree's HEAD should be on evolving/abc123.
      const head = git(worktreeRoot, ["symbolic-ref", "HEAD"]);
      expect(head).toBe("refs/heads/evolving/abc123");
      // a.txt should be present (checked out from main).
      expect(existsSync(join(worktreeRoot, "a.txt"))).toBe(true);
    });
  });

  test("sets gc.auto=0 for the new worktree (S-R3-1)", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "gc1",
        baseBranch: "main",
      });
      const value = git(worktreeRoot, ["config", "--worktree", "--get", "gc.auto"]);
      expect(value).toBe("0");
    });
  });

  test("creates a loose ref under refs/heads/evolving/<runId> (S-R4-1)", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      await addWorktree({ repoRoot: repo, runId: "loose1", baseBranch: "main" });
      const looseRefPath = join(repo, ".git", "refs", "heads", "evolving", "loose1");
      expect(existsSync(looseRefPath)).toBe(true);
      const sha = readFileSync(looseRefPath, "utf8").trim();
      const headSha = git(repo, ["rev-parse", "main"]);
      expect(sha).toBe(headSha);
    });
  });

  test("rolls back when the gc.auto config step fails", async () => {
    // Force failure by passing a baseBranch that doesn't exist — the
    // `worktree add` step itself fails, but the contract is that rollback
    // must leave no stray worktree directory or branch ref.
    await withTempGitRepo(commitInitial, async (repo) => {
      await expect(
        addWorktree({ repoRoot: repo, runId: "fail1", baseBranch: "no-such-branch" }),
      ).rejects.toThrow();
      // No worktree directory should remain.
      expect(existsSync(join(repo, ".evolving", "worktrees", "fail1"))).toBe(false);
    });
  });
});

describe("removeWorktree", () => {
  test("removes both the worktree directory and the evolving/<runId> branch", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "rm1",
        baseBranch: "main",
      });
      expect(existsSync(worktreeRoot)).toBe(true);
      await removeWorktree({ repoRoot: repo, runId: "rm1" });
      expect(existsSync(worktreeRoot)).toBe(false);
      // Branch should be gone.
      const r = spawnSync("git", ["show-ref", "--verify", "refs/heads/evolving/rm1"], {
        cwd: repo,
        stdio: "pipe",
      });
      expect(r.status).not.toBe(0);
    });
  });

  test("is idempotent — second call on a missing run is a no-op", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      await addWorktree({ repoRoot: repo, runId: "rm2", baseBranch: "main" });
      await removeWorktree({ repoRoot: repo, runId: "rm2" });
      await removeWorktree({ repoRoot: repo, runId: "rm2" }); // must not throw
    });
  });

  test("recursive rm defense: cleans the directory even if git forgot it", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const stray = join(repo, ".evolving", "worktrees", "stray");
      mkdirSync(stray, { recursive: true });
      writeFileSync(join(stray, "junk.txt"), "x");
      await removeWorktree({ repoRoot: repo, runId: "stray" });
      expect(existsSync(stray)).toBe(false);
    });
  });
});

describe("listEvolvingWorktrees", () => {
  test("returns empty when only the main worktree exists", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      expect(await listEvolvingWorktrees(repo)).toEqual([]);
    });
  });

  test("lists every evolving/* worktree with runId, head, branch, root", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      await addWorktree({ repoRoot: repo, runId: "alpha", baseBranch: "main" });
      await addWorktree({ repoRoot: repo, runId: "beta", baseBranch: "main" });
      const entries = await listEvolvingWorktrees(repo);
      const ids = entries.map((e) => e.runId).sort();
      expect(ids).toEqual(["alpha", "beta"]);
      const alpha = entries.find((e) => e.runId === "alpha");
      if (!alpha) throw new Error("expected alpha worktree to be listed");
      expect(alpha.branch).toBe("evolving/alpha");
      // git canonicalizes paths in `worktree list --porcelain`; compare
      // via realpath so macOS `/var → /private/var` doesn't false-fail.
      expect(realpathSync(alpha.worktreeRoot)).toBe(
        realpathSync(join(repo, ".evolving", "worktrees", "alpha")),
      );
      expect(alpha.head).toMatch(/^[0-9a-f]{40}$/);
    });
  });

  test("ignores non-evolving worktrees and the main worktree", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      // A user-created worktree on a non-evolving branch.
      const otherDir = join(tmpdir(), `evolving-other-${Date.now()}`);
      git(repo, ["worktree", "add", "-b", "feature/x", otherDir]);
      try {
        await addWorktree({ repoRoot: repo, runId: "only", baseBranch: "main" });
        const entries = await listEvolvingWorktrees(repo);
        expect(entries.map((e) => e.runId)).toEqual(["only"]);
      } finally {
        git(repo, ["worktree", "remove", "--force", otherDir]);
      }
    });
  });
});

describe("scrubBareRepoPlants", () => {
  test("succeeds on a clean worktree", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "scrub1",
        baseBranch: "main",
      });
      await scrubBareRepoPlants(worktreeRoot, "scrub1");
    });
  });

  // Parametrize over every plant name in `BARE_REPO_PLANT_NAMES` so a
  // future code change that special-cases one of these (or drops it from
  // the set) trips a test rather than silently widening the bare-repo
  // attack surface. `kind` controls whether we materialize the plant as
  // a regular file or a directory — git interprets `objects`, `refs`,
  // `info`, `branches`, and `hooks` as bare-repo directories and the
  // others as plain files.
  const PLANT_CASES: Array<{ name: string; kind: "file" | "dir" }> = [
    { name: "HEAD", kind: "file" },
    { name: "objects", kind: "dir" },
    { name: "refs", kind: "dir" },
    { name: "packed-refs", kind: "file" },
    { name: "index", kind: "file" },
    { name: "config", kind: "file" },
    { name: "description", kind: "file" },
    { name: "info", kind: "dir" },
    { name: "branches", kind: "dir" },
    { name: "hooks", kind: "dir" },
  ];

  for (const { name, kind } of PLANT_CASES) {
    test(`throws BareRepoPlantError on a planted ${kind} named "${name}"`, async () => {
      await withTempGitRepo(commitInitial, async (repo) => {
        // Use the plant name in the runId so every iteration has a fresh
        // worktree (runId is the on-disk path discriminator).
        const runId = `plant-${name.replace(/[^a-z0-9]/gi, "")}`;
        const { worktreeRoot } = await addWorktree({
          repoRoot: repo,
          runId,
          baseBranch: "main",
        });
        const plantPath = join(worktreeRoot, name);
        if (kind === "file") {
          writeFileSync(plantPath, "x");
        } else {
          mkdirSync(plantPath);
        }
        await expect(scrubBareRepoPlants(worktreeRoot, runId)).rejects.toBeInstanceOf(
          BareRepoPlantError,
        );
      });
    });
  }

  test("throws BareRepoPlantError on a top-level symlink pointing outside the worktree", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "plant3",
        baseBranch: "main",
      });
      // symlink to a path well outside the worktree.
      const escapeTarget = join(tmpdir(), `evolving-escape-${Date.now()}`);
      mkdirSync(escapeTarget);
      try {
        symlinkSync(escapeTarget, join(worktreeRoot, "escape"));
        await expect(scrubBareRepoPlants(worktreeRoot, "plant3")).rejects.toBeInstanceOf(
          BareRepoPlantError,
        );
      } finally {
        // Cleanup happens via withTempGitRepo's rm of repo, but escapeTarget is
        // outside that. Best-effort.
        try {
          spawnSync("rm", ["-rf", escapeTarget]);
        } catch {
          // ignore
        }
      }
    });
  });

  test("allows a top-level symlink that resolves inside the worktree", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "plant4",
        baseBranch: "main",
      });
      mkdirSync(join(worktreeRoot, "subdir"));
      symlinkSync(join(worktreeRoot, "subdir"), join(worktreeRoot, "ok-link"));
      await scrubBareRepoPlants(worktreeRoot, "plant4");
    });
  });

  test("throws BareRepoPlantError when the .git pointer file is tampered", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "plant5",
        baseBranch: "main",
      });
      writeFileSync(join(worktreeRoot, ".git"), "gitdir: /tmp/attacker/.git\n");
      await expect(scrubBareRepoPlants(worktreeRoot, "plant5")).rejects.toBeInstanceOf(
        BareRepoPlantError,
      );
    });
  });

  test("throws BareRepoPlantError when the .git pointer file is malformed", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "plant6",
        baseBranch: "main",
      });
      writeFileSync(join(worktreeRoot, ".git"), "not a gitdir line\n");
      await expect(scrubBareRepoPlants(worktreeRoot, "plant6")).rejects.toBeInstanceOf(
        BareRepoPlantError,
      );
    });
  });

  test("throws BareRepoPlantError when the .git pointer file is missing", async () => {
    await withTempGitRepo(commitInitial, async (repo) => {
      const { worktreeRoot } = await addWorktree({
        repoRoot: repo,
        runId: "plant7",
        baseBranch: "main",
      });
      // Replace .git pointer file by removing it.
      spawnSync("rm", [join(worktreeRoot, ".git")]);
      await expect(scrubBareRepoPlants(worktreeRoot, "plant7")).rejects.toBeInstanceOf(
        BareRepoPlantError,
      );
    });
  });
});
