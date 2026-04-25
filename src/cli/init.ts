/**
 * `evolving init` — scaffolds the on-disk artifacts spec §11 calls out:
 *
 *   - `evolving.config.json` at the repo root (skipped if it exists; `--reinit`
 *     overwrites). Contains the goal + boundaries + safety + metrics shape.
 *   - `evolving/<tag>` branch, created from current HEAD if missing.
 *   - `.evolving/prompts/*.md` (default tag) or `.evolving/<tag>/prompts/*.md`
 *     (named tag) populated with the four default agent prompts. Existing
 *     files are preserved — humans evolve these.
 *   - `.gitignore` entries: `evolving.log.jsonl`, `.evolving/lock`,
 *     `.evolving/<tag>/`, `.evolving/retrospectives/`.
 *
 * v1 is non-interactive: a default config template is written when the
 * config file is missing. Interactive prompts (goal, boundaries) can come
 * later — for now the user edits `evolving.config.json` after init. The
 * function is idempotent: re-running on an initialized repo only touches
 * what's missing (with `--reinit` to overwrite the config).
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitError, runGit } from "../git/run-git.js";
import { scaffoldPrompts } from "../persistence/scaffold-prompts.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";

export interface InitCommandOptions {
  cwd: string;
  tag?: string;
  /** When true, overwrite `evolving.config.json` even if present. */
  reinit?: boolean;
}

export interface InitCommandIO {
  print: (line: string) => void;
}

export type InitCommandExit =
  | { kind: "ok"; tag: string; branch: string }
  | { kind: "git-error"; reason: string };

const DEFAULT_CONFIG = {
  version: 1,
  goal: "Improve this project — fill in your specific goal here.",
  boundaries: {
    protectedPaths: [],
    allowedFileExtensions: [".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".css"],
    allowDelete: false,
    allowedCommands: [],
    testFilePatterns: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/*.test.js",
      "**/*.test.jsx",
      "**/*.spec.js",
      "**/*_test.py",
      "**/test_*.py",
      "**/tests/**",
      "**/test/**",
      "**/__tests__/**",
    ],
  },
  testing: {
    command: "npm test",
    coverageThreshold: 80,
  },
  runtime: {
    backend: "claude-cli",
    timeoutMinutes: 15,
    timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
  },
  safety: {
    maxCyclesWithoutProgress: 5,
    maxTokensPerCycle: 100_000,
    maxTotalTokens: 1_000_000,
  },
  retrospect: { windowSize: 20 },
  metrics: {},
};

const GITIGNORE_BLOCK = [
  "# evolving",
  "evolving.log.jsonl",
  ".evolving/lock",
  ".evolving/retrospectives/",
  ".evolving/*/lock",
  ".evolving/*/evolving.log.jsonl",
  ".evolving/*/retrospectives/",
];

export async function initCommand(
  opts: InitCommandOptions,
  io: InitCommandIO,
): Promise<InitCommandExit> {
  const tag = opts.tag ?? DEFAULT_TAG;
  const branch = `evolving/${tag}`;
  const paths = resolveTagPaths(opts.cwd, tag);
  const configPath = join(opts.cwd, "evolving.config.json");

  // 1. Config.
  if (!existsSync(configPath) || opts.reinit) {
    await writeFile(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf8");
    io.print(`wrote ${configPath}`);
  } else {
    io.print(`kept existing ${configPath}`);
  }

  // 2. Branch.
  try {
    await ensureBranch(opts.cwd, branch);
    io.print(`on branch ${branch}`);
  } catch (err) {
    return { kind: "git-error", reason: (err as Error).message };
  }

  // 3. Prompts.
  const result = await scaffoldPrompts(paths.promptsDir);
  if (result.written.length > 0) {
    io.print(`wrote ${result.written.length} prompt file(s) under ${paths.promptsDir}`);
  }
  if (result.kept.length > 0) {
    io.print(`kept ${result.kept.length} existing prompt file(s) under ${paths.promptsDir}`);
  }

  // 4. .gitignore entries.
  await ensureGitignore(opts.cwd);
  io.print("ensured .gitignore entries");

  // 5. Commit the scaffold per spec §11 step 6 — leaving the working tree
  // dirty would make the very next `evolving run` abort with `dirty-tree`.
  // Path-scoped add: only the files init actually wrote, never `-A`.
  try {
    await commitScaffold(opts.cwd, paths.promptsDir);
    io.print("committed scaffold");
  } catch (err) {
    return { kind: "git-error", reason: (err as Error).message };
  }

  return { kind: "ok", tag, branch };
}

async function commitScaffold(cwd: string, promptsDir: string): Promise<void> {
  // Stage only the things init touches: config, .gitignore, and the prompts dir.
  // Use git's relative-path expectations (no leading slash). `promptsDir` is
  // already absolute; pass the repo-relative form.
  const relPrompts = promptsDir.startsWith(cwd)
    ? promptsDir.slice(cwd.length).replace(/^\/+/, "")
    : promptsDir;
  await runGit(cwd, ["add", "evolving.config.json", ".gitignore", relPrompts]);
  // If nothing was staged (re-init on a clean tree), don't try to commit.
  const status = await runGit(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (status.trim().length === 0) return;
  await runGit(cwd, ["commit", "-q", "-m", "evolving: scaffold"]);
}

async function ensureBranch(cwd: string, branch: string): Promise<void> {
  // `git rev-parse --verify <branch>` exits 0 if it exists.
  let exists = false;
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    exists = true;
  } catch (err) {
    // Non-existent branch: rev-parse exits 1 with --quiet. Other failures
    // (missing git, corrupt repo) bubble up.
    if (!(err instanceof GitError && err.exitCode === 1)) throw err;
  }
  if (!exists) {
    await runGit(cwd, ["checkout", "-q", "-b", branch]);
    return;
  }
  // Branch exists — switch to it if not already there.
  const head = (await runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"])).trim();
  if (head !== `refs/heads/${branch}`) {
    await runGit(cwd, ["checkout", "-q", branch]);
  }
}

async function ensureGitignore(cwd: string): Promise<void> {
  const path = join(cwd, ".gitignore");
  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const lines = new Set(existing.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_BLOCK.filter((l) => !lines.has(l));
  if (missing.length === 0) return;
  await mkdir(cwd, { recursive: true });
  const trailing = existing.endsWith("\n") || existing.length === 0 ? "" : "\n";
  await writeFile(path, `${existing}${trailing}${missing.join("\n")}\n`, "utf8");
}
