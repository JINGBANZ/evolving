import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { defaultConfirm, mergeCommand } from "../../../src/cli/merge.js";
import { withTempGitRepo } from "../../helpers/temp-git-repo.js";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const yes = () => Promise.resolve(true);
const no = () => Promise.resolve(false);

/**
 * Shared scaffolding: seed `main`, branch off `evolving/main`, add a commit
 * on `evolving/main`, then return to caller on `evolving/main`. Mirrors the
 * shape an `evolving init` + at least one keep cycle would leave.
 */
async function setupEvolvingBranch(repoPath: string): Promise<void> {
  writeFileSync(join(repoPath, "README.md"), "seed\n");
  runSync(repoPath, "git", ["add", "."]);
  runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
  runSync(repoPath, "git", ["checkout", "-q", "-b", "evolving/main"]);
  writeFileSync(join(repoPath, "feature.ts"), "export const x = 1;\n");
  runSync(repoPath, "git", ["add", "."]);
  runSync(repoPath, "git", ["commit", "-q", "-m", "cycle 1: add feature"]);
}

describe("mergeCommand", () => {
  test("happy path — confirms then fast-forwards evolving/<tag> into target", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("ok");

      // Currently on the target branch (main), with the evolving commit applied.
      expect(git(cwd, "branch", "--show-current")).toBe("main");
      // The feature file is now on main.
      expect(git(cwd, "ls-files", "feature.ts")).toContain("feature.ts");

      const out = lines.join("\n");
      expect(out).toMatch(/merging.*evolving\/main.*into.*main/i);
      expect(out).toMatch(/merge complete/i);
    });
  });

  test("user declines confirmation — branch stays on evolving/<tag>, target unchanged", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: no }, io);
      expect(r.kind).toBe("aborted");

      // Working branch unchanged.
      expect(git(cwd, "branch", "--show-current")).toBe("evolving/main");
      // Target branch was not advanced — it still points at the seed commit.
      const mainTip = git(cwd, "rev-parse", "main");
      const seedHash = git(cwd, "rev-parse", "evolving/main~1");
      expect(mainTip).toBe(seedHash);

      expect(lines.join("\n")).toMatch(/aborted/i);
    });
  });

  test("dirty working tree — refuses to merge", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      writeFileSync(join(cwd, "uncommitted.ts"), "x\n");
      // Track-but-uncommitted to ensure status sees it.
      runSync(cwd, "git", ["add", "uncommitted.ts"]);

      const { io } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("dirty-tree");
      // Branch unchanged.
      expect(git(cwd, "branch", "--show-current")).toBe("evolving/main");
    });
  });

  test("evolving branch missing — branch-error", async () => {
    await withTempGitRepo(
      async (repoPath) => {
        writeFileSync(join(repoPath, "README.md"), "seed\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        // No `evolving/main` branch.
      },
      async (cwd) => {
        const { io, lines } = captureIO();
        const r = await mergeCommand({ cwd, confirm: yes }, io);
        expect(r.kind).toBe("branch-error");
        expect(lines.join("\n")).toMatch(/evolving\/main/);
      },
    );
  });

  test("target branch missing — branch-error", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, into: "nope-not-here", confirm: yes }, io);
      expect(r.kind).toBe("branch-error");
      expect(lines.join("\n")).toMatch(/nope-not-here/);
    });
  });

  test("merge conflict — leaves repo conflicted, returns merge-failed with unmergedPaths", async () => {
    await withTempGitRepo(
      async (repoPath) => {
        writeFileSync(join(repoPath, "feature.ts"), "export const x = 1;\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        runSync(repoPath, "git", ["checkout", "-q", "-b", "evolving/main"]);
        writeFileSync(join(repoPath, "feature.ts"), "export const x = 2; // evolving\n");
        runSync(repoPath, "git", ["commit", "-aq", "-m", "evolving change"]);
        // Diverging change on main.
        runSync(repoPath, "git", ["checkout", "-q", "main"]);
        writeFileSync(join(repoPath, "feature.ts"), "export const x = 3; // main\n");
        runSync(repoPath, "git", ["commit", "-aq", "-m", "main change"]);
        // Return to evolving/main so the command's pre-conditions hold.
        runSync(repoPath, "git", ["checkout", "-q", "evolving/main"]);
      },
      async (cwd) => {
        const { io, lines } = captureIO();
        const r = await mergeCommand({ cwd, confirm: yes }, io);
        expect(r.kind).toBe("merge-failed");
        if (r.kind === "merge-failed") expect(r.unmergedPaths).toBe(true);
        // Currently on main with conflict markers in the index.
        expect(git(cwd, "branch", "--show-current")).toBe("main");
        const status = git(cwd, "status", "--porcelain");
        expect(status).toMatch(/^UU /m);
        expect(lines.join("\n")).toMatch(/conflict/i);
      },
    );
  });

  test("named tag — uses evolving/<tag> as the source", async () => {
    await withTempGitRepo(
      async (repoPath) => {
        writeFileSync(join(repoPath, "README.md"), "seed\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        runSync(repoPath, "git", ["checkout", "-q", "-b", "evolving/experiment"]);
        writeFileSync(join(repoPath, "exp.ts"), "export const e = 1;\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "exp cycle 1"]);
      },
      async (cwd) => {
        const { io } = captureIO();
        const r = await mergeCommand({ cwd, tag: "experiment", confirm: yes }, io);
        expect(r.kind).toBe("ok");
        expect(git(cwd, "branch", "--show-current")).toBe("main");
        expect(git(cwd, "ls-files", "exp.ts")).toContain("exp.ts");
      },
    );
  });

  test("detached HEAD — refuses with branch-error", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      // Detach HEAD by checking out the commit hash directly.
      const hash = git(cwd, "rev-parse", "HEAD");
      runSync(cwd, "git", ["checkout", "-q", "--detach", hash]);

      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("branch-error");
      expect(lines.join("\n")).toMatch(/detached/i);
    });
  });

  test("defaultConfirm returns true on `y`/`yes`, false otherwise", async () => {
    async function ask(line: string): Promise<boolean> {
      const input = new PassThrough();
      const output = new Writable({ write: (_c, _e, cb) => cb() });
      const result = defaultConfirm(input, output);
      input.end(`${line}\n`);
      return result;
    }
    expect(await ask("y")).toBe(true);
    expect(await ask("Y")).toBe(true);
    expect(await ask("yes")).toBe(true);
    expect(await ask("YES")).toBe(true);
    expect(await ask("n")).toBe(false);
    expect(await ask("")).toBe(false);
    expect(await ask("maybe")).toBe(false);
  });

  test("nothing to merge — already up to date returns ok", async () => {
    await withTempGitRepo(
      async (repoPath) => {
        // evolving/main exists but points at the same commit as main.
        writeFileSync(join(repoPath, "README.md"), "seed\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        runSync(repoPath, "git", ["branch", "evolving/main"]);
        runSync(repoPath, "git", ["checkout", "-q", "evolving/main"]);
      },
      async (cwd) => {
        const { io, lines } = captureIO();
        const r = await mergeCommand({ cwd, confirm: yes }, io);
        expect(r.kind).toBe("ok");
        expect(lines.join("\n")).toMatch(/already up to date|no changes/i);
      },
    );
  });
});
