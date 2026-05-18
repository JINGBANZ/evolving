import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { defaultConfirm, mergeCommand } from "../../../src/cli/merge.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

// Pass `env: sanitizedGitEnv()` rather than relying on inherited process.env.
// Bun's `spawnSync` snapshots `process.env` at startup, so the module-level
// identity injection in `temp-git-repo.ts` doesn't reach `spawnSync` calls
// that omit the option — `git commit` then fails on CI runners with no
// global user.name / user.email. (Async `spawn` reads process.env live, which
// is why production `runGit` and the `init`/`run` e2e tests aren't affected.)
function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8", env: sanitizedGitEnv() });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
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
 * Default runId the legacy-style tests below resolve against. A
 * `.evolving/runs/<runId>/` dir is created so `resolveRun` finds exactly
 * one run and auto-resolves with no selector.
 */
const FIXED_RUN_ID = "deadbeef";
const FIXED_RUN_BRANCH = `evolving/${FIXED_RUN_ID}`;

/**
 * Shared scaffolding: seed `main`, register a single run-dir, branch off
 * `evolving/<runId>`, add a commit, then return to caller on the run
 * branch. Mirrors the shape an `evolving init` + at least one keep cycle
 * would leave.
 */
async function setupEvolvingBranch(repoPath: string): Promise<void> {
  writeFileSync(join(repoPath, "README.md"), "seed\n");
  runSync(repoPath, "git", ["add", "."]);
  runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
  mkdirSync(join(repoPath, ".evolving", "runs", FIXED_RUN_ID), { recursive: true });
  runSync(repoPath, "git", ["checkout", "-q", "-b", FIXED_RUN_BRANCH]);
  writeFileSync(join(repoPath, "feature.ts"), "export const x = 1;\n");
  runSync(repoPath, "git", ["add", "."]);
  runSync(repoPath, "git", ["commit", "-q", "-m", "cycle 1: add feature"]);
}

describe("mergeCommand", () => {
  test("happy path — confirms then fast-forwards evolving/<runId> into target", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("ok");

      // Currently on the target branch (main), with the evolving commit applied.
      expect(git(cwd, "branch", "--show-current")).toBe("main");
      // The feature file is now on main.
      expect(git(cwd, "ls-files", "feature.ts")).toContain("feature.ts");

      const out = lines.join("\n");
      expect(out).toMatch(new RegExp(`merging.*${FIXED_RUN_BRANCH}.*into.*main`, "i"));
      expect(out).toMatch(/merge complete/i);
    });
  });

  test("user declines confirmation — branch stays on evolving/<runId>, target unchanged", async () => {
    await withTempGitRepo(setupEvolvingBranch, async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: no }, io);
      expect(r.kind).toBe("aborted");

      // Working branch unchanged.
      expect(git(cwd, "branch", "--show-current")).toBe(FIXED_RUN_BRANCH);
      // Target branch was not advanced — it still points at the seed commit.
      const mainTip = git(cwd, "rev-parse", "main");
      const seedHash = git(cwd, "rev-parse", `${FIXED_RUN_BRANCH}~1`);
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
      expect(git(cwd, "branch", "--show-current")).toBe(FIXED_RUN_BRANCH);
    });
  });

  test("evolving branch missing — branch-error", async () => {
    await withTempGitRepo(
      async (repoPath) => {
        writeFileSync(join(repoPath, "README.md"), "seed\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        // Register a run-dir so resolveRun finds it; the evolving branch
        // itself is intentionally absent so the source-branch pre-flight
        // hits branch-error.
        mkdirSync(join(repoPath, ".evolving", "runs", FIXED_RUN_ID), { recursive: true });
      },
      async (cwd) => {
        const { io, lines } = captureIO();
        const r = await mergeCommand({ cwd, confirm: yes }, io);
        expect(r.kind).toBe("branch-error");
        expect(lines.join("\n")).toMatch(new RegExp(FIXED_RUN_BRANCH));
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
        mkdirSync(join(repoPath, ".evolving", "runs", FIXED_RUN_ID), { recursive: true });
        runSync(repoPath, "git", ["checkout", "-q", "-b", FIXED_RUN_BRANCH]);
        writeFileSync(join(repoPath, "feature.ts"), "export const x = 2; // evolving\n");
        runSync(repoPath, "git", ["commit", "-aq", "-m", "evolving change"]);
        // Diverging change on main.
        runSync(repoPath, "git", ["checkout", "-q", "main"]);
        writeFileSync(join(repoPath, "feature.ts"), "export const x = 3; // main\n");
        runSync(repoPath, "git", ["commit", "-aq", "-m", "main change"]);
        // Return to the run branch so the command's pre-conditions hold.
        runSync(repoPath, "git", ["checkout", "-q", FIXED_RUN_BRANCH]);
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
        // The run branch exists but points at the same commit as main.
        writeFileSync(join(repoPath, "README.md"), "seed\n");
        runSync(repoPath, "git", ["add", "."]);
        runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
        mkdirSync(join(repoPath, ".evolving", "runs", FIXED_RUN_ID), { recursive: true });
        runSync(repoPath, "git", ["branch", FIXED_RUN_BRANCH]);
        runSync(repoPath, "git", ["checkout", "-q", FIXED_RUN_BRANCH]);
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

/**
 * Run-path scaffolding: seed `main`, create a `.evolving/runs/<runId>/`
 * dir (so `resolveRun` finds it) and an `evolving/<runId>` branch with one
 * commit ahead of main. Optionally write a label file. Returns to caller on
 * `evolving/<runId>`.
 */
function setupRunBranch(opts: {
  runId: string;
  label?: string;
}): (repoPath: string) => Promise<void> {
  return async (repoPath) => {
    writeFileSync(join(repoPath, "README.md"), "seed\n");
    runSync(repoPath, "git", ["add", "."]);
    runSync(repoPath, "git", ["commit", "-q", "-m", "seed"]);
    const runDir = join(repoPath, ".evolving", "runs", opts.runId);
    mkdirSync(runDir, { recursive: true });
    if (opts.label !== undefined) {
      writeFileSync(join(runDir, "label"), `${opts.label}\n`);
    }
    runSync(repoPath, "git", ["checkout", "-q", "-b", `evolving/${opts.runId}`]);
    writeFileSync(join(repoPath, "feature.ts"), "export const x = 1;\n");
    runSync(repoPath, "git", ["add", "."]);
    runSync(repoPath, "git", ["commit", "-q", "-m", "cycle 1: add feature"]);
  };
}

describe("mergeCommand — run-path resolution", () => {
  test("--run <runId> merges from evolving/<runId> into target", async () => {
    const runId = "abc12345";
    await withTempGitRepo(setupRunBranch({ runId }), async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, run: runId, confirm: yes }, io);
      expect(r.kind).toBe("ok");
      expect(git(cwd, "branch", "--show-current")).toBe("main");
      expect(git(cwd, "ls-files", "feature.ts")).toContain("feature.ts");

      const out = lines.join("\n");
      expect(out).toMatch(new RegExp(`evolving/${runId}.*into.*main`, "i"));
      // Confirmation summary mentions the runId so the user knows what's
      // being merged.
      expect(out).toContain(runId);
    });
  });

  test("--label <name> merges from the matching run", async () => {
    const runId = "abc12346";
    await withTempGitRepo(setupRunBranch({ runId, label: "perf" }), async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, label: "perf", confirm: yes }, io);
      expect(r.kind).toBe("ok");
      expect(git(cwd, "branch", "--show-current")).toBe("main");
      // Summary surfaces both runId and label so the user can sanity-check.
      const out = lines.join("\n");
      expect(out).toContain(runId);
      expect(out).toContain("perf");
    });
  });

  test("auto-resolves when exactly one run exists and no selector is passed", async () => {
    const runId = "abc12347";
    await withTempGitRepo(setupRunBranch({ runId }), async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("ok");
      expect(git(cwd, "branch", "--show-current")).toBe("main");
      // The auto-resolved runId appears in the merge summary.
      expect(lines.join("\n")).toContain(runId);
    });
  });

  test("returns run-ambiguous when multiple runs exist and no selector is passed", async () => {
    const runId = "abc12348";
    const second = "ffff0000";
    await withTempGitRepo(setupRunBranch({ runId }), async (cwd) => {
      // Add a second run-dir so resolveRun reports ambiguity. We don't need
      // a real branch — the command bails before the branch-exists check.
      mkdirSync(join(cwd, ".evolving/runs", second), { recursive: true });
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, confirm: yes }, io);
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        const ids = r.runs.map((x) => x.runId).sort();
        expect(ids).toEqual([runId, second].sort());
      }
      // Working branch unchanged — no checkout happens on ambiguous exit.
      expect(git(cwd, "branch", "--show-current")).toBe(`evolving/${runId}`);
      // The user sees both runIds in the print stream.
      expect(lines.some((l) => l.includes(runId))).toBe(true);
      expect(lines.some((l) => l.includes(second))).toBe(true);
    });
  });

  test("returns run-not-found for an unknown runId", async () => {
    const runId = "abc12349";
    await withTempGitRepo(setupRunBranch({ runId }), async (cwd) => {
      const { io, lines } = captureIO();
      const r = await mergeCommand({ cwd, run: "deadbeef", confirm: yes }, io);
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") expect(r.reason).toContain("deadbeef");
      // No branch switch on the not-found exit.
      expect(git(cwd, "branch", "--show-current")).toBe(`evolving/${runId}`);
      expect(lines.join("\n")).toContain("deadbeef");
    });
  });

  test("returns run-not-found for an unknown label", async () => {
    const runId = "abc1234a";
    await withTempGitRepo(setupRunBranch({ runId, label: "perf" }), async (cwd) => {
      const { io } = captureIO();
      const r = await mergeCommand({ cwd, label: "no-such-label", confirm: yes }, io);
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") expect(r.reason).toContain("no-such-label");
    });
  });
});
