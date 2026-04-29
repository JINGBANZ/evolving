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
import { providerEnvVarFor } from "../agent-runtime/runtime.js";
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
 * `text` and `select` are the generic question primitives backend-specific
 * prompts use (see `BACKEND_INIT`). Adding a new field to a backend's init
 * flow does not require extending `InitPrompts`.
 */
export interface SelectOption {
  /** The string returned to the caller when this option is chosen. */
  value: string;
  /** Short label shown in the option list. */
  label: string;
  /** Optional secondary line shown next to the label. */
  description?: string;
}

export interface InitPrompts {
  goal: () => Promise<string>;
  backend: () => Promise<string>;
  text: (question: string) => Promise<string>;
  /**
   * Pick one of `options` by its `value`. Production renders a numbered
   * list and reads a digit; tests inject the chosen value directly.
   */
  select: (args: { question: string; options: SelectOption[] }) => Promise<string>;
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

/**
 * What a backend's prompt step produces: the `runtime` block destined for
 * `evolving.config.json`, plus optional `envWrites` to persist to the repo's
 * local `.env` file (used by the bring-your-own-key flow to capture the
 * provider's API key alongside the config). `initCommand` applies both.
 */
type BackendInitResult<K extends BackendName> = {
  runtime: RuntimeFor<K>;
  /** Env vars to merge into `<cwd>/.env`. Persisted alongside the config. */
  envWrites?: Record<string, string>;
};

type BackendInitMap = {
  [K in BackendName]: {
    /** Shown next to the backend name in the prompt's option list. */
    label: string;
    /**
     * Prompt the user for backend-specific fields and return the runtime
     * block (and any env vars to persist). Throw to abort init with the
     * thrown message as the user-facing reason.
     */
    promptRuntime: (prompts: InitPrompts) => Promise<BackendInitResult<K>>;
  };
};

const DEFAULT_TIME_BUDGET = { scout: 3, worker: 9, gatekeeper: 3 } as const;
const DEFAULT_TIMEOUT_MINUTES = 15;

/**
 * Curated model presets shown when the user picks the API-key backend.
 * Each preset uses the corresponding provider's native API key (e.g.
 * `DEEPSEEK_API_KEY`); the runtime wires the matching provider package
 * directly. The list is intentionally short for now and will be extended.
 */
const MODEL_PRESETS: SelectOption[] = [
  { value: "deepseek/deepseek-v4", label: "DeepSeek V4", description: "DeepSeek" },
];

const BACKEND_INIT: BackendInitMap = {
  "claude-cli": {
    label: "Claude Code (uses your Claude subscription; no API key required)",
    async promptRuntime() {
      return {
        runtime: {
          backend: "claude-cli",
          timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
          timeBudget: { ...DEFAULT_TIME_BUDGET },
        },
      };
    },
  },
  "ai-sdk": {
    label: "Bring-your-own API key",
    async promptRuntime(prompts) {
      const model = await prompts.select({
        question: "Model:",
        options: MODEL_PRESETS,
      });
      if (model.length === 0) {
        throw new Error("no model selected");
      }
      const envVar = providerEnvVarFor(model);
      if (!envVar) {
        // Should not happen with the curated preset list, but if a future
        // preset is added without a provider entry the user gets a clear
        // error before any config is written.
        throw new Error(`no provider package wired for model '${model}'`);
      }
      const envWrites: Record<string, string> = {};
      // Skip the prompt if the key is already in the environment — the
      // user has already told us via shell/dotenv. Otherwise prompt and
      // persist to <cwd>/.env so subsequent `evolving run` invocations
      // pick it up without re-prompting.
      if (!process.env[envVar]) {
        const key = (await prompts.text(`API key (${envVar}): `)).trim();
        if (key.length === 0) {
          throw new Error(`${envVar} cannot be empty`);
        }
        envWrites[envVar] = key;
      }
      return {
        runtime: {
          backend: "ai-sdk",
          model,
          timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
          timeBudget: { ...DEFAULT_TIME_BUDGET },
        },
        envWrites,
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
  ".env",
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
    let answers: {
      goal: string;
      runtime: Config["runtime"];
      envWrites?: Record<string, string>;
    };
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
    if (answers.envWrites && Object.keys(answers.envWrites).length > 0) {
      const written = await mergeEnvFile(opts.cwd, answers.envWrites);
      io.print(`wrote ${written.join(", ")} to .env`);
    }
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

async function collectAnswers(prompts: InitPrompts): Promise<{
  goal: string;
  runtime: Config["runtime"];
  envWrites?: Record<string, string>;
}> {
  const rawGoal = await prompts.goal();
  const goal = rawGoal.trim();
  if (goal.length === 0) {
    throw new Error("evolving goal cannot be empty");
  }
  const rawBackend = (await prompts.backend()).trim();
  if (!isBackendName(rawBackend)) {
    throw new Error(
      `unsupported runtime backend '${rawBackend}' — supported: ${BACKEND_NAMES.join(", ")}`,
    );
  }
  const result = await BACKEND_INIT[rawBackend].promptRuntime(prompts);
  return { goal, runtime: result.runtime, envWrites: result.envWrites };
}

/**
 * Merge `<cwd>/.env` with `entries`. Existing entries with the same name are
 * overwritten; other lines (comments, unrelated keys) are preserved.
 * Returns the names of the keys that were written (for user feedback).
 */
async function mergeEnvFile(cwd: string, entries: Record<string, string>): Promise<string[]> {
  const path = join(cwd, ".env");
  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const written: string[] = [];
  const overwriteRe = (name: string) => new RegExp(`^${name}=.*$`, "m");
  let next = existing;
  for (const [name, value] of Object.entries(entries)) {
    const line = `${name}=${value}`;
    if (overwriteRe(name).test(next)) {
      // Function form: `line` is treated literally — a key containing `$1`,
      // `$&`, `$$`, etc. would otherwise be interpreted as a backreference.
      next = next.replace(overwriteRe(name), () => line);
    } else {
      const sep = next.length === 0 || next.endsWith("\n") ? "" : "\n";
      next = `${next}${sep}${line}\n`;
    }
    written.push(name);
  }
  if (!next.endsWith("\n")) next += "\n";
  await writeFile(path, next, "utf8");
  return written;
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
  // Numbered-list selector. Empty input picks option 1; out-of-range or
  // non-numeric replies re-prompt. A real EOF (Ctrl-D, closed stdin) trips
  // `closedAbort` and rejects the `question()` call naturally.
  const askSelect: InitPrompts["select"] = async ({ question, options }) => {
    if (options.length === 0) {
      throw new Error("select() called with no options");
    }
    const { rl: reader, signal } = ensureRl();
    output.write(`${question}\n`);
    options.forEach((opt, i) => {
      const tail = opt.description ? ` — ${opt.description}` : "";
      output.write(`  ${i + 1}) ${opt.label}${tail}\n`);
    });
    while (true) {
      const answer = await reader.question(`Pick one [1-${options.length}, default 1]: `, {
        signal,
      });
      const trimmed = answer.trim();
      if (trimmed.length === 0) return options[0].value;
      const n = Number(trimmed);
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        return options[n - 1].value;
      }
      output.write(`  invalid choice '${trimmed}' — enter a number 1-${options.length}\n`);
    }
  };

  return {
    goal: async () => {
      const { rl: reader, signal } = ensureRl();
      return await reader.question("Evolving goal: ", { signal });
    },
    backend: async () => {
      // The user only sees `BACKEND_INIT[name].label` — the raw `name`
      // (e.g. `ai-sdk`) is implementation jargon and stays in `value`,
      // which the orchestrator parses but the user never reads.
      return await askSelect({
        question: "Runtime backend:",
        options: BACKEND_NAMES.map((name) => ({
          value: name,
          label: BACKEND_INIT[name].label,
        })),
      });
    },
    text: async (question) => {
      const { rl: reader, signal } = ensureRl();
      return await reader.question(question, { signal });
    },
    select: askSelect,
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
