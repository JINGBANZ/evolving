import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getGitDiffSummary, normalizeRenamePath } from "../../../src/git/diff-summary.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

function git(repo: string, args: string[]): void {
  const r = spawnSync("git", args, {
    cwd: repo,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

function must<T>(value: T | undefined, msg: string): T {
  if (value === undefined) throw new Error(`expected ${msg}, got undefined`);
  return value;
}

describe("getGitDiffSummary", () => {
  test("code-file modification reports line counts", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.ts"), "line 1\nline 2\n");
        git(repo, ["add", "a.ts"]);
        git(repo, ["commit", "-m", "init"]);
        writeFileSync(join(repo, "a.ts"), "line 1\nline 2\nline 3\n");
        git(repo, ["add", "a.ts"]);
        git(repo, ["commit", "-m", "add line"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: ["**/*.test.ts"],
        });
        expect(summary.files).toHaveLength(1);
        const f = must(summary.files[0], "first diff file");
        expect(f.path).toBe("a.ts");
        expect(f.wasDeleted).toBe(false);
        expect(f.linesAdded).toBe(1);
        expect(f.linesRemoved).toBe(0);
        expect(f.addedLines).toEqual([]);
        expect(f.removedLines).toEqual([]);
      },
    );
  });

  test("new file: appears in summary, linesRemoved=0, not deleted", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "seed.ts"), "x\n");
        git(repo, ["add", "seed.ts"]);
        git(repo, ["commit", "-m", "init"]);
        writeFileSync(join(repo, "new.ts"), "y\n");
        git(repo, ["add", "new.ts"]);
        git(repo, ["commit", "-m", "add"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: [],
        });
        const f = must(
          summary.files.find((x) => x.path === "new.ts"),
          "new.ts entry",
        );
        expect(f.wasDeleted).toBe(false);
        expect(f.linesRemoved).toBe(0);
      },
    );
  });

  test("file deletion: wasDeleted=true", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.ts"), "x\n");
        git(repo, ["add", "a.ts"]);
        git(repo, ["commit", "-m", "init"]);
        unlinkSync(join(repo, "a.ts"));
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-m", "del"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: [],
        });
        const f = must(
          summary.files.find((x) => x.path === "a.ts"),
          "a.ts entry",
        );
        expect(f.wasDeleted).toBe(true);
      },
    );
  });

  test("git mv: file appears at new path, not flagged as deleted", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.ts"), "some content line one\nline two\nline three\n");
        git(repo, ["add", "a.ts"]);
        git(repo, ["commit", "-m", "init"]);
        renameSync(join(repo, "a.ts"), join(repo, "b.ts"));
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-m", "rename"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: [],
        });
        // With -M rename detection, the file appears once at its new path
        // and is NOT flagged as deleted (which would otherwise trip the
        // classifier's testsDeleted counter).
        const renamed = must(
          summary.files.find((x) => x.path === "b.ts"),
          "renamed entry at new path",
        );
        expect(renamed.wasDeleted).toBe(false);
        expect(summary.files.find((x) => x.path === "a.ts")).toBeUndefined();
      },
    );
  });

  test("binary change reports 0/0 without throwing", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "img.bin"), Buffer.from([0, 1, 2, 3]));
        git(repo, ["add", "img.bin"]);
        git(repo, ["commit", "-m", "init"]);
        writeFileSync(join(repo, "img.bin"), Buffer.from([4, 5, 6, 7, 8]));
        git(repo, ["add", "img.bin"]);
        git(repo, ["commit", "-m", "change"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: [],
        });
        const f = must(
          summary.files.find((x) => x.path === "img.bin"),
          "img.bin entry",
        );
        expect(f.linesAdded).toBe(0);
        expect(f.linesRemoved).toBe(0);
      },
    );
  });

  test("test files populate addedLines/removedLines; code files do not", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
        writeFileSync(join(repo, "a.test.ts"), "import { x } from './a'; expect(x).toBe(1);\n");
        git(repo, ["add", "a.ts", "a.test.ts"]);
        git(repo, ["commit", "-m", "init"]);
        writeFileSync(join(repo, "a.ts"), "export const x = 2;\n");
        writeFileSync(
          join(repo, "a.test.ts"),
          "import { x } from './a'; expect(x).toBe(2); expect(x).toBeGreaterThan(0);\n",
        );
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-m", "update"]);
      },
      async (repo) => {
        const summary = await getGitDiffSummary({
          cwd: repo,
          ref: "HEAD~1",
          testFilePatterns: ["**/*.test.ts"],
        });
        const code = must(
          summary.files.find((x) => x.path === "a.ts"),
          "a.ts entry",
        );
        const testF = must(
          summary.files.find((x) => x.path === "a.test.ts"),
          "a.test.ts entry",
        );
        expect(code.addedLines).toEqual([]);
        expect(code.removedLines).toEqual([]);
        expect(testF.addedLines.length).toBeGreaterThan(0);
        expect(testF.removedLines.length).toBeGreaterThan(0);
      },
    );
  });

  test("rejects when ref does not exist", async () => {
    await withTempGitRepo(
      async (repo) => {
        writeFileSync(join(repo, "a.ts"), "x\n");
        git(repo, ["add", "a.ts"]);
        git(repo, ["commit", "-m", "init"]);
      },
      async (repo) => {
        await expect(
          getGitDiffSummary({
            cwd: repo,
            ref: "nonexistent-ref-name",
            testFilePatterns: [],
          }),
        ).rejects.toThrow();
      },
    );
  });
});

describe("normalizeRenamePath", () => {
  test("top-level rename: 'old.ts => new.ts' → 'new.ts'", () => {
    expect(normalizeRenamePath("old.ts => new.ts")).toBe("new.ts");
  });

  test("in-directory rename: 'pkg/{old.ts => new.ts}' → 'pkg/new.ts'", () => {
    expect(normalizeRenamePath("pkg/{old.ts => new.ts}")).toBe("pkg/new.ts");
  });

  test("intermediate-dir rename: 'src/{a => b}/util.ts' → 'src/b/util.ts'", () => {
    expect(normalizeRenamePath("src/{a => b}/util.ts")).toBe("src/b/util.ts");
  });

  test("non-rename path passes through unchanged", () => {
    expect(normalizeRenamePath("src/parser.ts")).toBe("src/parser.ts");
  });
});
