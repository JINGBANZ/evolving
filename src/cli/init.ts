/**
 * `evolving init` — scaffolds the on-disk artifacts spec §11 calls out:
 *
 *   - `evolving.config.json` at the repo root (skipped if it exists; `--reinit`
 *     overwrites). Built from interactive answers (goal + runtime backend);
 *     boundaries use a safe-defaults preset that the user edits in the
 *     config file afterward.
 *   - `evolving/<tag>` branch, created from current HEAD if missing.
 *   - `.evolving/prompts/*.md` (default tag) or `.evolving/<tag>/prompts/*.md`
 *     (named tag) populated with the four default agent prompts. Existing
 *     files are preserved — humans evolve these.
 *   - `.gitignore` entries: `evolving.log.jsonl`, `.evolving/lock`,
 *     `.evolving/<tag>/`, `.evolving/retrospectives/`.
 *
 * The function is idempotent: re-running on an initialized repo only touches
 * what's missing (with `--reinit` to overwrite the config). Prompts are only
 * invoked when the config is being (re)written — second runs without
 * `--reinit` skip them entirely.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { GitError, runGit } from "../git/run-git.js";
import { scaffoldPrompts } from "../persistence/scaffold-prompts.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import { BACKEND_NAMES, type BackendName, type Config } from "../schema/config.js";

/**
 * Interactive question seam. Tests inject canned answers; production wires
 * a `node:readline` instance against stdin/stdout (see `defaultPrompts`).
 * Mirrors the `confirm` seam in `src/cli/merge.ts`. `dispose` releases any
 * underlying resource (e.g. a readline interface) and runs in a `finally`
 * around the prompt session so a thrown question doesn't pin the event loop.
 *
 * `text` is the generic question primitive backend-specific prompts use
 * (see `BACKEND_INIT`). Adding a new field to a backend's init flow does
 * not require extending `InitPrompts`.
 */
export interface InitPrompts {
  goal: () => Promise<string>;
  backend: () => Promise<string>;
  text: (question: string) => Promise<string>;
  dispose?: () => void;
}

export interface InitCommandOptions {
  cwd: string;
  tag?: string;
  /** When true, overwrite `evolving.config.json` even if present. */
  reinit?: boolean;
  /** Test seam — defaults to a real readline-on-stdin prompter. */
  prompts?: InitPrompts;
}

export interface InitCommandIO {
  print: (line: string) => void;
}

export type InitCommandExit =
  | { kind: "ok"; tag: string; branch: string }
  | { kind: "git-error"; reason: string }
  | { kind: "input-error"; reason: string };

/**
 * Per-backend init descriptor. Adding a new backend requires:
 *   1. Add the variant to `src/schema/config.ts`'s discriminated union.
 *   2. Add an entry to `BACKEND_INIT` here.
 *
 * The `BackendInitMap` annotation makes step 2 a compile-time obligation
 * (every backend must have an entry) AND narrows each entry's return type
 * to the matching runtime variant — a `claude-cli` entry that accidentally
 * returns an `ai-sdk` shape (or vice versa) fails to typecheck.
 */
type RuntimeFor<K extends BackendName> = Extract<Config["runtime"], { backend: K }>;

type BackendInitMap = {
  [K in BackendName]: {
    /** Shown next to the backend name in the prompt's option list. */
    label: string;
    /**
     * Prompt the user for backend-specific fields and return the runtime
     * block that goes into `evolving.config.json`. Throw to abort init with
     * the thrown message as the user-facing reason.
     */
    promptRuntime: (prompts: InitPrompts) => Promise<RuntimeFor<K>>;
  };
};

const DEFAULT_TIME_BUDGET = { scout: 3, worker: 9, gatekeeper: 3 } as const;
const DEFAULT_TIMEOUT_MINUTES = 15;

const BACKEND_INIT: BackendInitMap = {
  "claude-cli": {
    label: "Claude Code subprocess (uses your Claude subscription)",
    async promptRuntime() {
      return {
        backend: "claude-cli",
        timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
        timeBudget: { ...DEFAULT_TIME_BUDGET },
      };
    },
  },
  "ai-sdk": {
    label: "Vercel AI SDK in-process (multi-provider via AI Gateway; needs AI_GATEWAY_API_KEY)",
    async promptRuntime(prompts) {
      const model = (
        await prompts.text("AI Gateway model id (e.g. anthropic/claude-sonnet-4.5): ")
      ).trim();
      if (model.length === 0) {
        throw new Error("model id cannot be empty for the ai-sdk backend");
      }
      return {
        backend: "ai-sdk",
        model,
        timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
        timeBudget: { ...DEFAULT_TIME_BUDGET },
      };
    },
  },
};

/**
 * Safe-defaults boundaries preset. The user is expected to edit
 * `evolving.config.json` after init to widen these — that's the documented
 * UX (spec §11). Keep the preset conservative: no allowed shell commands,
 * no protected paths beyond the implicit `.git` block (enforced in code,
 * not config), no deletes, and a permissive code-file extension list.
 */
const BOUNDARIES_PRESET = {
  protectedPaths: [] as string[],
  allowedFileExtensions: [".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".css"],
  allowDelete: false,
  allowedCommands: [] as string[],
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
};

function buildConfig(args: { goal: string; runtime: Config["runtime"] }) {
  return {
    version: 1,
    goal: args.goal,
    boundaries: BOUNDARIES_PRESET,
    testing: {
      command: "npm test",
      coverageThreshold: 80,
    },
    runtime: args.runtime,
    safety: {
      maxCyclesWithoutProgress: 5,
      maxTokensPerCycle: 100_000,
      maxTotalTokens: 1_000_000,
    },
    retrospect: { windowSize: 20 },
    metrics: {},
  };
}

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
  const writeFreshConfig = !existsSync(configPath) || opts.reinit === true;
  if (writeFreshConfig) {
    const prompts = opts.prompts ?? defaultPrompts();
    let answers: { goal: string; runtime: Config["runtime"] };
    try {
      answers = await collectAnswers(prompts);
    } catch (err) {
      const reason = (err as Error).message;
      io.print(`init aborted: ${reason}`);
      return { kind: "input-error", reason };
    } finally {
      // Always release the prompter — a thrown question (e.g. EOF on stdin)
      // would otherwise leave the readline pinning the event loop.
      prompts.dispose?.();
    }
    const cfg = buildConfig(answers);
    await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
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

async function collectAnswers(
  prompts: InitPrompts,
): Promise<{ goal: string; runtime: Config["runtime"] }> {
  const rawGoal = await prompts.goal();
  const goal = rawGoal.trim();
  if (goal.length === 0) {
    throw new Error("project goal cannot be empty");
  }
  const rawBackend = (await prompts.backend()).trim();
  if (!isBackendName(rawBackend)) {
    throw new Error(
      `unsupported runtime backend '${rawBackend}' — supported: ${BACKEND_NAMES.join(", ")}`,
    );
  }
  const runtime = await BACKEND_INIT[rawBackend].promptRuntime(prompts);
  return { goal, runtime };
}

function isBackendName(value: string): value is BackendName {
  return (BACKEND_NAMES as readonly string[]).includes(value);
}

/**
 * Default readline-backed prompter. Exported for symmetry with `defaultConfirm`
 * in `merge.ts` so a focused test can stub stdin/stdout instead of the real
 * terminal. Production users never construct this directly.
 *
 * The readline is created lazily on the first `question()` and torn down by
 * `dispose()` — the caller (`initCommand`) wraps the question session in a
 * `try/finally` to guarantee cleanup even when a question rejects.
 */
export function defaultPrompts(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): InitPrompts {
  let rl: ReturnType<typeof createInterface> | null = null;
  // Tied to the readline lifecycle — fires when the underlying stream ends
  // (Ctrl-D, EOF on a piped stdin, etc.) so a pending `question()` rejects
  // instead of hanging forever.
  let closedAbort: AbortController | null = null;
  const ensureRl = () => {
    if (!rl) {
      rl = createInterface({ input, output });
      closedAbort = new AbortController();
      rl.once("close", () => {
        closedAbort?.abort(new Error("stdin closed before an answer was provided"));
      });
    }
    return { rl, signal: closedAbort?.signal };
  };
  return {
    goal: async () => {
      const { rl: reader, signal } = ensureRl();
      return await reader.question("Project goal: ", { signal });
    },
    backend: async () => {
      const { rl: reader, signal } = ensureRl();
      // List every registered backend with its label so the user can pick
      // an unfamiliar option without consulting docs. Default to the first
      // entry in the registry on empty input.
      output.write("Runtime backend:\n");
      for (const name of BACKEND_NAMES) {
        output.write(`  - ${name}: ${BACKEND_INIT[name].label}\n`);
      }
      const answer = await reader.question(
        `Pick one [${BACKEND_NAMES.join("/")}, default ${BACKEND_NAMES[0]}]: `,
        { signal },
      );
      const trimmed = answer.trim();
      return trimmed.length === 0 ? BACKEND_NAMES[0] : trimmed;
    },
    text: async (question) => {
      const { rl: reader, signal } = ensureRl();
      return await reader.question(question, { signal });
    },
    dispose: () => {
      rl?.close();
      rl = null;
      closedAbort = null;
    },
  };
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
