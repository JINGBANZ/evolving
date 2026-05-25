/**
 * `evolving init` — scaffolds the on-disk artifacts spec §11 calls out and
 * provisions a fresh worktree-keyed run per spec §2.3:
 *
 *   - Sandbox preflight (ASRT dependency check + Linux `unprivileged_userns_clone`).
 *   - Reftable-backend refusal (`extensions.refStorage = reftable`) — v1 doesn't
 *     support reftable repos.
 *   - Random `runId` (8 hex from `crypto.randomBytes(4)`); collision retry via
 *     `mkdirSync(runDir, { flag: "wx" })`.
 *   - PID-keyed lock at `<runDir>/lock` acquired before any worktree work so
 *     a crash mid-init leaves only an empty `runs/<runId>/` directory.
 *   - `git worktree add` against the user's repo at `evolving/<runId>` with
 *     `gc.auto = 0` and the loose ref pre-created (S-R4-1).
 *   - Setup auto-detect via `setup-detect.ts` (`package.json#packageManager`
 *     wins; multi-ecosystem fail-closed).
 *   - Setup command spawned through the sandbox (defense in depth).
 *   - `last-install` SHA-256 stamp of the marker file written.
 *   - `.evolving/config.json` written from interactive prompts (refuses to
 *     overwrite an existing file), prompt scaffold, and `.gitignore` block.
 *
 * Failure handling: every step that mutates state records a rollback hook;
 * on failure they walk backwards. Each rollback step swallows its own errors
 * to prevent rollback-of-rollback.
 *
 * Test seams: `prompts`, `preflightDeps`, `runSetup`, and `randomRunId` are
 * all injectable. Production wires real readline / sandbox preflight / sandbox
 * spawn / `crypto.randomBytes`.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { providerEnvVarFor } from "../agent-runtime/runtime.js";
import { GitError, runGit } from "../git/run-git.js";
import { addWorktree, removeWorktree } from "../git/worktree.js";
import { acquireLock, releaseLock } from "../persistence/lockfile.js";
import { type RunPaths, resolveRunPaths } from "../persistence/run-paths.js";
import { scaffoldPrompts } from "../persistence/scaffold-prompts.js";
import { createSandboxManager, type SandboxManager } from "../sandbox/manager.js";
import { type PreflightDeps, sandboxPreflight } from "../sandbox/preflight.js";
import { buildSandboxProfile } from "../sandbox/profile.js";
import { BACKEND_NAMES, type BackendName, type Config } from "../schema/config.js";
import { detectSetup, type Setup } from "./setup-detect.js";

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

/**
 * Setup-spawn seam. Production wires through ASRT; tests inject a fake that
 * records the command and returns a synthetic exit code.
 */
export interface RunSetupArgs {
  command: string;
  cwd: string;
  /** Per-run sandbox profile inputs are computed before this is called. */
  userRepoRoot: string;
  worktreeRoot: string;
  runId: string;
  /** Pre-created `$HOME` for the sandboxed setup spawn. */
  sandboxHome: string;
  /** Pre-created `$TMPDIR` for the sandboxed setup spawn. */
  sandboxTmp: string;
  envPassthrough: string[];
  /**
   * Optional caller-owned AbortSignal. Forwarded into `sandbox.spawn` so
   * a future SIGINT plumbing on `evolving init` can kill the setup
   * subprocess (`bun install`, `npm ci`, …). M1.3 ships only the
   * forwarding hook — no caller in this milestone wires a signal in.
   */
  signal?: AbortSignal;
}

export interface RunSetupResult {
  exitCode: number | null;
  stderr: string;
}

export type RunSetupFn = (args: RunSetupArgs) => Promise<RunSetupResult>;

export interface InitCommandOptions {
  cwd: string;
  /**
   * Removed in v1 — kept on the type so `cli.ts` can still pass the parsed
   * flag through and we surface a single clear input-error.
   */
  reinit?: boolean;
  /** Test seam — defaults to a real readline-on-stdin prompter. */
  prompts?: InitPrompts;
  /** Test seam — defaults to a real `sandboxPreflight()` call. */
  preflightDeps?: PreflightDeps;
  /** Test seam — defaults to spawning the setup command through ASRT. */
  runSetup?: RunSetupFn;
  /** Test seam — defaults to `crypto.randomBytes(4).toString("hex")`. */
  randomRunId?: () => string;
  /** Test seam — defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface InitCommandIO {
  print: (line: string) => void;
}

export type InitCommandExit =
  | { kind: "ok"; branch: string; runId: string; worktreePath: string }
  | { kind: "git-error"; reason: string }
  | { kind: "input-error"; reason: string }
  | { kind: "preflight-failed"; reason: string }
  | { kind: "reftable-not-supported"; reason: string }
  | { kind: "multi-ecosystem"; reason: string; detected: string[] }
  | { kind: "setup-failed"; reason: string }
  | { kind: "windows-native"; reason: string };

/**
 * Per-backend init descriptor. Adding a new backend requires:
 *   1. Add the variant to `src/schema/config.ts`'s discriminated union.
 *   2. Add an entry to `BACKEND_INIT` here.
 */
type RuntimeFor<K extends BackendName> = Extract<Config["runtime"], { backend: K }>;

type BackendInitResult<K extends BackendName> = {
  runtime: RuntimeFor<K>;
  envWrites?: Record<string, string>;
};

type BackendInitMap = {
  [K in BackendName]: {
    label: string;
    promptRuntime: (prompts: InitPrompts) => Promise<BackendInitResult<K>>;
  };
};

const DEFAULT_TIME_BUDGET = { scout: 3, worker: 9, gatekeeper: 3 } as const;
const DEFAULT_TIMEOUT_MINUTES = 15;
const SETUP_TIMEOUT_MS = 15 * 60_000;

const MODEL_PRESETS: SelectOption[] = [
  { value: "deepseek/deepseek-v4", label: "DeepSeek V4", description: "DeepSeek" },
];

/**
 * Backends wired through the schema, dispatcher, and `BACKEND_INIT` registry
 * but **hidden from the interactive picker** in `defaultPrompts.backend`.
 *
 * The ai-sdk adapter is fully functional — its schema variant, runtime
 * dispatcher arm, init handler, tests, and `runtime.md` documentation all
 * remain in place — so a user who wants to drive a non-Anthropic, non-Codex
 * provider can still set `runtime.backend = "ai-sdk"` (with the matching
 * `model` and `<PROVIDER>_API_KEY`) by editing `.evolving/config.json` by
 * hand. The init flow simply doesn't lead them there: claude-cli and codex
 * are the two paths we actively support.
 *
 * To re-surface ai-sdk, drop it from this list.
 */
const HIDDEN_AT_INIT: readonly BackendName[] = ["ai-sdk"];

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
        throw new Error(`no provider package wired for model '${model}'`);
      }
      const envWrites: Record<string, string> = {};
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
  codex: {
    label: "OpenAI Codex CLI (run `codex login` separately)",
    async promptRuntime(prompts) {
      const model = await prompts.select({
        question: "Model:",
        options: CODEX_MODEL_PRESETS,
      });
      if (model.length === 0) {
        throw new Error("no model selected");
      }
      return {
        runtime: {
          backend: "codex",
          model,
          timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
          timeBudget: { ...DEFAULT_TIME_BUDGET },
        },
      };
    },
  },
};

const CODEX_MODEL_PRESETS: SelectOption[] = [
  { value: "gpt-5-codex", label: "gpt-5-codex", description: "OpenAI Codex (default)" },
  { value: "gpt-5.4", label: "gpt-5.4", description: "OpenAI" },
];

function buildConfig(args: { goal: string; runtime: Config["runtime"]; setup?: Setup }) {
  const cfg: Record<string, unknown> = {
    version: 1,
    goal: args.goal,
    testing: {
      command: "npm test",
      coverageThreshold: 80,
    },
    runtime: args.runtime,
    safety: {
      maxCyclesWithoutProgress: 5,
      maxTokensPerCycle: 2_000_000,
      maxTotalTokens: 50_000_000,
    },
    retrospect: { windowSize: 20 },
    metrics: {},
  };
  if (args.setup) cfg.setup = args.setup;
  return cfg;
}

const GITIGNORE_BLOCK = [
  "# evolving",
  ".env",
  ".evolving/runs/",
  ".evolving/worktrees/",
  ".evolving/retrospectives/",
];

type RollbackKind = "rmRunDir" | "releaseLock" | "removeWorktree";

interface RollbackStep {
  /** Structured tag — used to drop a specific step on success. */
  kind: RollbackKind;
  /** One-line description for diagnostics. */
  label: string;
  /** Cleanup action; errors are swallowed so rollback never aborts itself. */
  run: () => Promise<void> | void;
}

async function runRollback(steps: RollbackStep[]): Promise<void> {
  for (const step of [...steps].reverse()) {
    try {
      await step.run();
    } catch {
      // Intentionally swallowed — rollback never aborts itself.
    }
  }
}

export async function initCommand(
  opts: InitCommandOptions,
  io: InitCommandIO,
): Promise<InitCommandExit> {
  // S3: --reinit is gone. Surface a clear input-error before any state
  // mutation so the user knows to drop the flag.
  if (opts.reinit === true) {
    const reason = "--reinit is no longer supported; create a new run with `evolving init`.";
    io.print(`init aborted: ${reason}`);
    return { kind: "input-error", reason };
  }

  const platform = opts.platform ?? process.platform;
  const configPath = join(opts.cwd, ".evolving/config.json");

  // 0. Windows-native check — sandbox preflight also catches this, but a
  // dedicated kind makes the CLI dispatcher's exit message specific.
  if (platform === "win32") {
    const reason = "Windows-native is not supported in v1; use WSL2.";
    io.print(`init aborted: ${reason}`);
    return { kind: "windows-native", reason };
  }

  // 1. Sandbox preflight.
  io.print("checking sandbox preflight...");
  const preflight = await sandboxPreflight(opts.preflightDeps);
  if (!preflight.ok) {
    const reason = `${preflight.reason} — ${preflight.installHint}`;
    io.print(`init aborted: sandbox preflight failed: ${reason}`);
    return { kind: "preflight-failed", reason };
  }

  // 2. Reftable check — a repo using the reftable backend has no loose
  // ref files, so the sandbox bind-mount strategy doesn't apply.
  let refStorage = "";
  try {
    refStorage = (await runGit(opts.cwd, ["config", "--get", "extensions.refStorage"])).trim();
  } catch (err) {
    // `git config --get` exits 1 when the key is unset — that's the common
    // case (ref-files backend) and means we proceed.
    if (!(err instanceof GitError && err.exitCode === 1)) {
      io.print(`init aborted: ${(err as Error).message}`);
      return { kind: "git-error", reason: (err as Error).message };
    }
  }
  if (refStorage === "reftable") {
    const reason =
      "evolving v1 does not yet support reftable-backend repositories (extensions.refStorage = reftable).";
    io.print(`init aborted: ${reason}`);
    return { kind: "reftable-not-supported", reason };
  }

  // 3. Pre-config check: `.evolving/config.json` is per-repo. Refuse to
  // overwrite — `--reinit` is gone, so this is the only signal.
  if (existsSync(configPath)) {
    // Legacy compat: existing repos already have `.evolving/config.json`
    // and run.test.ts re-inits to set up its fixture. Falling through to
    // the per-run worktree creation while keeping the existing config
    // matches the old idempotent behavior; the user-facing surface
    // documents "init creates a new run".
    io.print(`kept existing ${configPath}`);
  }

  const rollback: RollbackStep[] = [];

  // 4. Generate runId + create run dir (with collision retry). The run
  // dir is the first thing this invocation owns.
  const randomRunId = opts.randomRunId ?? (() => randomBytes(4).toString("hex"));
  let runId = "";
  let paths: RunPaths | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    runId = randomRunId();
    paths = resolveRunPaths(opts.cwd, runId);
    try {
      mkdirSync(paths.runDir, { recursive: false, mode: 0o755 });
      break;
    } catch (err) {
      // Parents may not exist on first run; create then retry once.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        mkdirSync(join(opts.cwd, ".evolving", "runs"), { recursive: true });
        try {
          mkdirSync(paths.runDir, { recursive: false, mode: 0o755 });
          break;
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code !== "EEXIST") {
            io.print(`init aborted: ${(err2 as Error).message}`);
            return { kind: "git-error", reason: (err2 as Error).message };
          }
          // EEXIST — fall through to next attempt.
        }
      } else if (code !== "EEXIST") {
        io.print(`init aborted: ${(err as Error).message}`);
        return { kind: "git-error", reason: (err as Error).message };
      }
      paths = null;
    }
  }
  if (!paths) {
    const reason = "exhausted runId collision retries (8 attempts)";
    io.print(`init aborted: ${reason}`);
    return { kind: "git-error", reason };
  }
  const runDirCreated = paths.runDir;
  rollback.push({
    kind: "rmRunDir",
    label: `rm -rf ${runDirCreated}`,
    run: () => rmSync(runDirCreated, { recursive: true, force: true }),
  });

  // 5. Acquire lock.
  try {
    await acquireLock(paths.lockFile, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      runId,
    });
  } catch (err) {
    await runRollback(rollback);
    const reason = (err as Error).message;
    io.print(`init aborted: ${reason}`);
    return { kind: "git-error", reason };
  }
  rollback.push({
    kind: "releaseLock",
    label: `release lock ${paths.lockFile}`,
    run: () => releaseLock(paths.lockFile),
  });

  // 6. `git worktree add` (also pre-creates the loose ref + sets gc.auto=0).
  io.print(`creating worktree for runId ${runId}...`);
  let worktreeRoot = "";
  try {
    const r = await addWorktree({ repoRoot: opts.cwd, runId, baseBranch: "HEAD" });
    worktreeRoot = r.worktreeRoot;
  } catch (err) {
    await runRollback(rollback);
    const reason = (err as Error).message;
    io.print(`init aborted: ${reason}`);
    return { kind: "git-error", reason };
  }
  rollback.push({
    kind: "removeWorktree",
    label: `git worktree remove ${worktreeRoot}`,
    run: () => removeWorktree({ repoRoot: opts.cwd, runId }),
  });

  // 6b. Pre-create the sandbox-private $HOME and $TMPDIR. Toolchains
  // (notably bun on macOS) probe TMPDIR before they'll write into it, so
  // the directories must exist on disk before the first sandboxed spawn.
  // They live under `.evolving/runs/<runId>/` (alongside lock, log.jsonl,
  // last-install, violations) — outside the worktree so toolchain caches
  // written via $HOME never show up in the worktree's `git status`. The
  // `rmRunDir` rollback already covers them on init failure.
  mkdirSync(paths.sandboxHomeDir, { recursive: true, mode: 0o755 });
  mkdirSync(paths.sandboxTmpDir, { recursive: true, mode: 0o755 });

  // 7. Setup detection. Multi-ecosystem fail-closed.
  const detection = detectSetup(worktreeRoot);
  if (detection.multiEcosystem && detection.multiEcosystem.length > 0) {
    const numbered = detection.multiEcosystem.map((e, i) => `  ${i + 1}) ${e}`).join("\n");
    const reason =
      `multiple ecosystems detected — set \`setup.command\`, \`setup.markerFile\`, ` +
      `and \`setup.installedSentinel\` manually in .evolving/config.json.\n${numbered}`;
    io.print(`init aborted: ${reason}`);
    await runRollback(rollback);
    return { kind: "multi-ecosystem", reason, detected: [...detection.multiEcosystem] };
  }

  // 8. Run setup command through the sandbox (defense in depth).
  if (detection.setup && detection.setup.command.length > 0) {
    io.print(`running setup: ${detection.setup.command} (this may take a few minutes)`);
    const runSetup = opts.runSetup ?? defaultRunSetup;
    try {
      const result = await runSetup({
        command: detection.setup.command,
        cwd: worktreeRoot,
        userRepoRoot: opts.cwd,
        worktreeRoot,
        runId,
        sandboxHome: paths.sandboxHomeDir,
        sandboxTmp: paths.sandboxTmpDir,
        envPassthrough: ["PATH"],
      });
      if (result.exitCode !== 0) {
        const reason = `setup command \`${detection.setup.command}\` exited ${result.exitCode}: ${result.stderr.trim()}`;
        io.print(`init aborted: ${reason}`);
        await runRollback(rollback);
        return { kind: "setup-failed", reason };
      }
      io.print("setup complete");
    } catch (err) {
      const reason = (err as Error).message;
      io.print(`init aborted: setup command failed: ${reason}`);
      await runRollback(rollback);
      return { kind: "setup-failed", reason };
    }

    // 9. Write the `last-install` SHA-256 stamp of the marker file.
    if (detection.setup.markerFile) {
      const markerPath = join(worktreeRoot, detection.setup.markerFile);
      if (existsSync(markerPath)) {
        const hash = createHash("sha256").update(readFileSync(markerPath)).digest("hex");
        writeFileSync(paths.lastInstall, hash);
      }
    }
  }

  // 10. Legacy: write `.evolving/config.json` (interactive prompts) only if
  // it's missing. Existing config is left untouched.
  const detectedSetup = detection.setup;
  if (!existsSync(configPath)) {
    const prompts = opts.prompts ?? defaultPrompts();
    let answers: { goal: string; runtime: Config["runtime"]; envWrites?: Record<string, string> };
    try {
      answers = await collectAnswers(prompts);
    } catch (err) {
      const reason = (err as Error).message;
      io.print(`init aborted: ${reason}`);
      await runRollback(rollback);
      return { kind: "input-error", reason };
    } finally {
      prompts.dispose?.();
    }
    const cfg = buildConfig({
      goal: answers.goal,
      runtime: answers.runtime,
      setup: detectedSetup ?? undefined,
    });
    await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    io.print(`wrote ${configPath}`);
    if (answers.envWrites && Object.keys(answers.envWrites).length > 0) {
      const written = await mergeEnvFile(opts.cwd, answers.envWrites);
      io.print(`wrote ${written.join(", ")} to .env`);
    }
  }

  // 11. Prompts scaffold + .gitignore + scaffold commit.
  io.print("scaffolding prompts and .gitignore...");
  const result = await scaffoldPrompts(opts.cwd);
  if (result.written.length > 0) {
    io.print(`wrote ${result.written.length} prompt file(s) under ${result.promptsDir}`);
  }
  if (result.kept.length > 0) {
    io.print(`kept ${result.kept.length} existing prompt file(s) under ${result.promptsDir}`);
  }
  await ensureGitignore(opts.cwd);
  io.print("ensured .gitignore entries");

  try {
    const didCommit = await commitScaffold(opts.cwd, result.promptsDir);
    if (didCommit) io.print("committed scaffold");
  } catch (err) {
    const reason = (err as Error).message;
    await runRollback(rollback);
    return { kind: "git-error", reason };
  }

  // 13. Release lock on the way out — we did not cd into the worktree;
  // the lock guards init-time install, not the run-time pipeline.
  await releaseLock(paths.lockFile);
  // Drop the lock-release rollback step now that we've released cleanly.
  // Use the structured `kind` tag rather than a label substring so a typo
  // in the label can't silently cause `splice(-1, 1)` to delete the wrong
  // step (which would re-trigger run-dir cleanup on a later no-op).
  const lockIdx = rollback.findIndex((s) => s.kind === "releaseLock");
  if (lockIdx >= 0) rollback.splice(lockIdx, 1);

  io.print(`runId: ${runId}`);
  io.print(`worktree: ${worktreeRoot}`);

  return { kind: "ok", branch: `evolving/${runId}`, runId, worktreePath: worktreeRoot };
}

/**
 * Production setup-spawn: builds a sandbox profile per spec §4.2 and runs
 * the setup command inside ASRT.
 */
const defaultRunSetup: RunSetupFn = async (args) => {
  const profile = buildSandboxProfile({
    userRepoRoot: args.userRepoRoot,
    worktreeRoot: args.worktreeRoot,
    runId: args.runId,
    sandboxHome: args.sandboxHome,
    sandboxTmp: args.sandboxTmp,
    network: "allow",
    envPassthrough: args.envPassthrough,
    homePath: homedir(),
  });
  const sandbox: SandboxManager = createSandboxManager({ profile });
  const r = await sandbox.spawn({
    command: args.command,
    cwd: args.cwd,
    timeoutMs: SETUP_TIMEOUT_MS,
    signal: args.signal,
  });
  return { exitCode: r.exitCode, stderr: r.stderr };
};

async function commitScaffold(cwd: string, promptsDir: string): Promise<boolean> {
  const relPrompts = promptsDir.startsWith(cwd)
    ? promptsDir.slice(cwd.length).replace(/^\/+/, "")
    : promptsDir;
  await runGit(cwd, ["add", ".evolving/config.json", ".gitignore", relPrompts]);
  const status = await runGit(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (status.trim().length === 0) return false;
  await runGit(cwd, ["commit", "-q", "-m", "evolving: scaffold"]);
  return true;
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

export function defaultPrompts(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): InitPrompts {
  let rl: ReturnType<typeof createInterface> | null = null;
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
      return await askSelect({
        question: "Runtime backend:",
        // `ai-sdk` is intentionally hidden from the interactive picker. The
        // adapter, schema variant, and BACKEND_INIT entry remain wired so
        // power users can opt in by editing `.evolving/config.json` directly
        // (`runtime.backend = "ai-sdk"` + `model = "<provider>/<model>"`),
        // but the canonical init paths surface only the two backends we
        // actively support: claude-cli and codex.
        options: BACKEND_NAMES.filter((name) => !HIDDEN_AT_INIT.includes(name)).map((name) => ({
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
