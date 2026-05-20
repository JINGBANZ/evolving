/**
 * `evolving pr` — off-pipeline PR-writer flow (M2.2 of the graceful-exit
 * + PR plan).
 *
 * Manually invoked, never by the orchestrator. Drafts a `{title, body}`
 * pair via the PR-writer agent role (M2.1), then forwards it to
 * `gh pr create`. The agent's input is synthesized from:
 *
 *   - the project goal (from `evolving.config.json`)
 *   - the commits on the run's `evolving/<runId>` branch ahead of `--base`
 *     — augmented with Worker notes pulled from the run's cycle log (`keep`
 *     entries carry `commit` + `task` + `learnings`, which give the agent
 *     much richer signal than commit messages alone)
 *   - the diff stats across the commit range (`git diff --stat`)
 *
 * Operationally:
 *
 *   - `--dry-run` prints the drafted title/body and the prospective
 *     `gh pr create` argv, then exits. No push, no `gh` invocation.
 *   - Default behavior: push the worktree branch to `origin` and invoke
 *     `gh pr create` outside the per-run sandbox (this is a user-invoked
 *     command, not the agent; `gh` needs network + filesystem access to
 *     `~/.config/gh/`).
 *
 * SIGINT during the agent call is single-stage abort — PR generation is
 * a one-shot off-pipeline action with no checkpoint/cycle to wind down,
 * so the two-stage UX from `run.ts` doesn't apply. The handler aborts the
 * in-flight agent immediately; the runtime's M1.1/M1.2 plumbing tears the
 * child down so no orphan `claude` process is left behind.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PR_WRITER_PROMPT_DEFAULT, PROMPT_FILES } from "../agent-runtime/default-prompts.js";
import { runPrWriter } from "../agent-runtime/run-agent.js";
import { type AgentRuntime, runtimeFromConfig } from "../agent-runtime/runtime.js";
import type { AgentRole } from "../agent-runtime/toolset.js";
import { runGit as defaultRunGit, GitError } from "../git/run-git.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import type { KeepEntry } from "../schema/log-entry.js";
import { defaultInstallSignalHandlers, formatActivityLine, type SignalHandlers } from "./run.js";

/**
 * Shape of the spawn seam tests inject for `gh`. We deliberately keep this
 * narrower than `Bun.spawn` — the command only needs to capture stdout,
 * stderr, and the exit code — so tests don't have to mock the whole
 * `Subprocess` surface area.
 */
export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SpawnFn = (argv: readonly string[]) => Promise<SpawnResult>;

export interface PrCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
  /** Explicit base branch the PR targets. Default `main`. */
  base?: string;
  /** When true, print the drafted PR + prospective gh argv and exit. */
  dryRun?: boolean;
  /** Override the runtime factory for tests. */
  runtimeFactory?: () => AgentRuntime;
  /** Override `runGit` for tests (no shell-out). */
  runGitFn?: (cwd: string, args: readonly string[]) => Promise<string>;
  /** Override the `gh` spawn for tests (no shell-out). */
  spawnFn?: SpawnFn;
  /** Override `Bun.which("gh")` for tests. */
  whichGh?: () => string | null;
  /**
   * Override registration of process signal handlers. Tests pass a no-op
   * (or a fake that fires SIGINT synchronously) so they don't pollute the
   * real `process` listeners or trigger the production fallback timer.
   */
  installSignalHandlers?: (handlers: SignalHandlers) => () => void;
}

export interface PrCommandIO {
  print: (line: string) => void;
}

export type PrCommandExit =
  | { kind: "ok"; url: string }
  | { kind: "ok-dry-run" }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] }
  | { kind: "config-error"; reason: string }
  | { kind: "no-commits"; reason: string }
  | { kind: "gh-missing"; reason: string }
  | { kind: "push-failed"; reason: string }
  | { kind: "gh-failed"; reason: string; exitCode: number; stderr: string }
  | { kind: "agent-failed"; reason: string }
  | { kind: "aborted"; reason: string };

interface ResolvedLayout {
  runId: string;
  branch: string;
  logPath: string;
  promptsDir: string;
  worktreeRoot: string;
}

async function resolveLayout(
  opts: PrCommandOptions,
): Promise<
  | { kind: "ok"; layout: ResolvedLayout }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });
  if (result.kind === "ok") {
    const paths = resolveRunPaths(opts.cwd, result.run.runId);
    return {
      kind: "ok",
      layout: {
        runId: result.run.runId,
        branch: `evolving/${result.run.runId}`,
        logPath: paths.logFile,
        promptsDir: paths.promptsDir,
        worktreeRoot: paths.worktreeDir,
      },
    };
  }
  if (result.kind === "ambiguous") return { kind: "ambiguous", runs: result.runs };
  return { kind: "not-found", reason: result.reason };
}

export async function prCommand(opts: PrCommandOptions, io: PrCommandIO): Promise<PrCommandExit> {
  const layoutResult = await resolveLayout(opts);
  if (layoutResult.kind === "not-found") {
    io.print(`pr aborted: ${layoutResult.reason}`);
    return { kind: "run-not-found", reason: layoutResult.reason };
  }
  if (layoutResult.kind === "ambiguous") {
    const lines = layoutResult.runs.map((r) =>
      r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`,
    );
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: layoutResult.runs };
  }
  const layout = layoutResult.layout;
  const base = opts.base ?? "main";
  const runGit = opts.runGitFn ?? defaultRunGit;

  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(join(opts.cwd, "evolving.config.json"));
  } catch (err) {
    const reason = (err as Error).message;
    io.print(`pr aborted: ${reason}`);
    return { kind: "config-error", reason };
  }

  // Enumerate the commits on the worktree branch ahead of `base`. Empty range
  // → no PR-worthy commits → bail. We trust git's view of the branch as
  // authoritative: per the user's clarification, non-keep cycles never land
  // a commit on the run branch, so the log range here should be exactly the
  // set of kept-cycle commits.
  let commitLog: string;
  try {
    commitLog = await runGit(layout.worktreeRoot, [
      "log",
      "--reverse",
      "--pretty=%h %s",
      `${base}..${layout.branch}`,
    ]);
  } catch (err) {
    if (err instanceof GitError) {
      io.print(`pr aborted: ${err.message}`);
      return { kind: "no-commits", reason: err.message };
    }
    throw err;
  }
  const commitLines = commitLog
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (commitLines.length === 0) {
    const reason = `no commits on ${layout.branch} ahead of ${base}`;
    io.print(`pr aborted: ${reason}`);
    return { kind: "no-commits", reason };
  }

  // Diff-stat for the agent's context. Defensive `try/catch` — a broken git
  // invocation here is not worth aborting the PR for; we hand the agent an
  // empty stat block in that case.
  let diffStat = "";
  try {
    diffStat = await runGit(layout.worktreeRoot, ["diff", "--stat", `${base}..${layout.branch}`]);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
  }

  // Load history; index keep entries by short hash so we can decorate the
  // commit list with worker notes. The worktree branch may carry short or
  // long hashes depending on how the log entry was written; we index by the
  // first 7 chars to match `--pretty=%h` (git's default short-hash width).
  const loaded = await loadHistory(layout.logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`pr: skipped ${loaded.malformedSkipped} malformed log line(s)`);
  }
  const keepByShortHash = new Map<string, KeepEntry>();
  for (const entry of loaded.entries) {
    if (entry.status !== "keep") continue;
    const short = entry.commit.slice(0, 7);
    keepByShortHash.set(short, entry);
  }

  // Build the agent input — goal + commit table (with worker notes) +
  // diff stats. Kept brief so we stay well under any reasonable input cap.
  const input = composeInput({
    goal: config.goal,
    base,
    branch: layout.branch,
    commitLines,
    keepByShortHash,
    diffStat,
  });

  // Synthesize a history summary for the preamble — the PR-writer is
  // off-pipeline so `cycleNumber: 0` is a placeholder, but the summary is
  // useful orientation. Matches how `retrospect.ts` builds its preamble.
  const historySummary =
    commitLines.length === 1
      ? "1 commit on this run."
      : `${commitLines.length} commits on this run.`;

  // Check `gh` up front (skipped for --dry-run) so a missing CLI fails
  // before we spend agent tokens on a PR draft that can't be submitted.
  if (!opts.dryRun) {
    const ghPath = opts.whichGh ? opts.whichGh() : Bun.which("gh");
    if (ghPath === null) {
      const reason = "gh not found on PATH; install from https://cli.github.com/ or pass --dry-run";
      io.print(`pr aborted: ${reason}`);
      return { kind: "gh-missing", reason };
    }
  }

  const rolePrompts = await loadRolePrompts(layout.promptsDir);
  const runtime = opts.runtimeFactory ? opts.runtimeFactory() : runtimeFromConfig(config);

  // Single-stage SIGINT abort — PR generation is a one-shot action with
  // no checkpoint to wind down. First Ctrl+C aborts the in-flight agent
  // immediately; the M1.1/M1.2 plumbing kills the child so no orphan
  // `claude` process is left behind. We arm the production fallback so a
  // wedged adapter can't hang the process past the natural exit.
  const prAbort = new AbortController();
  let aborted = false;
  const installSignals = opts.installSignalHandlers ?? defaultInstallSignalHandlers;
  const removeSignals = installSignals({
    async onSignal(_signal) {
      if (aborted) return { armFallback: false };
      aborted = true;
      io.print("received signal — aborting PR draft");
      prAbort.abort();
      return { armFallback: true };
    },
  });

  io.print("  → pr-writer (drafting PR — calling agent)");
  let agentResult: Awaited<ReturnType<typeof runPrWriter>>;
  try {
    agentResult = await runPrWriter(
      {
        runtime,
        config,
        rolePrompts,
        toolsetPaths: {
          logPath: layout.logPath,
          // PR-writer doesn't read prompts; pass an empty list rather than
          // widening the sandbox unnecessarily.
          retrospectorReadGlobs: [],
        },
        workingDir: layout.worktreeRoot,
        // Off-pipeline; cycleNumber 0 is an inert placeholder per the
        // pattern established by `retrospectCommand`.
        preamble: { cycleNumber: 0, historySummary },
        signal: prAbort.signal,
        onActivity: (event) => {
          const line = formatActivityLine(event);
          if (line) io.print(`      ${line}`);
        },
      },
      input,
    );
  } finally {
    removeSignals();
  }

  if (agentResult.kind === "aborted") {
    const reason = "pr draft aborted";
    io.print(`pr ${reason}`);
    return { kind: "aborted", reason };
  }
  if (agentResult.kind !== "ok") {
    const reason = describeAgentFailure(agentResult);
    io.print(`pr failed: ${reason}`);
    return { kind: "agent-failed", reason };
  }

  const { title, body } = agentResult.output;
  const ghArgv = [
    "gh",
    "pr",
    "create",
    "--base",
    base,
    "--head",
    layout.branch,
    "--title",
    title,
    "--body",
    body,
  ];

  if (opts.dryRun) {
    io.print(title);
    io.print("");
    io.print(body);
    io.print("");
    io.print(`Would run: ${shellQuoteArgv(ghArgv)}`);
    return { kind: "ok-dry-run" };
  }

  // Push the branch upstream so `gh pr create` has something to reference.
  try {
    await runGit(layout.worktreeRoot, ["push", "-u", "origin", layout.branch]);
  } catch (err) {
    if (err instanceof GitError) {
      const reason = err.message;
      io.print(`pr aborted: push failed: ${reason}`);
      return { kind: "push-failed", reason };
    }
    throw err;
  }

  const spawnFn = opts.spawnFn ?? defaultSpawnFn;
  const result = await spawnFn(ghArgv);
  if (result.exitCode !== 0) {
    const reason = `gh pr create exited ${result.exitCode}: ${result.stderr.trim()}`;
    io.print(`pr aborted: ${reason}`);
    return { kind: "gh-failed", reason, exitCode: result.exitCode, stderr: result.stderr };
  }
  const url = result.stdout.trim();
  io.print(url);
  return { kind: "ok", url };
}

interface ComposeInputArgs {
  goal: string;
  base: string;
  branch: string;
  commitLines: readonly string[];
  keepByShortHash: Map<string, KeepEntry>;
  diffStat: string;
}

function composeInput(args: ComposeInputArgs): string {
  const commitSection: string[] = [];
  for (const line of args.commitLines) {
    // `%h %s` — split once on the first space; the subject keeps any embedded
    // spaces. Defensive: if the line lacks a space (impossible for `%h %s`
    // output but cheap to guard), the whole line becomes the hash and the
    // subject is empty.
    const spaceIdx = line.indexOf(" ");
    const hash = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const subject = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1);
    commitSection.push(`- ${hash} ${subject}`);
    const entry = args.keepByShortHash.get(hash.slice(0, 7));
    if (entry) {
      commitSection.push(`  task: ${entry.task}`);
      // Worker notes live on the keep entry's `description` (1-sentence Worker
      // summary) and `learnings` (1-sentence what-was-learned). Both are
      // present on every keep entry per the schema.
      commitSection.push(`  description: ${entry.description}`);
      commitSection.push(`  learnings: ${entry.learnings}`);
    }
  }

  const lines = [
    `Draft a GitHub PR for the changes on ${args.branch} (target base: ${args.base}).`,
    "",
    "## Project goal",
    "",
    args.goal,
    "",
    "## Commits in this PR (oldest first)",
    "",
    commitSection.join("\n"),
    "",
    "## Diff stats",
    "",
    "```",
    args.diffStat.trim() || "(no diff)",
    "```",
  ];
  return lines.join("\n");
}

async function loadRolePrompts(promptsDir: string): Promise<Record<AgentRole, string>> {
  // Mirror `cli/run.ts`'s loader: read each role file from disk, fall back
  // to the bundled default on ENOENT. PR-writer specifically falls back to
  // `PR_WRITER_PROMPT_DEFAULT` so the command works before `evolving init`
  // scaffolds `pr-writer.md` to disk (that scaffolding is M2.3).
  const result: Record<AgentRole, string> = {
    scout: "",
    worker: "",
    gatekeeper: "",
    retrospector: "",
    "pr-writer": "",
  };
  const map: Array<[AgentRole, string]> = [
    ["scout", "scout.md"],
    ["worker", "worker.md"],
    ["gatekeeper", "gatekeeper.md"],
    ["retrospector", "retrospector.md"],
    ["pr-writer", "pr-writer.md"],
  ];
  for (const [role, filename] of map) {
    try {
      result[role] = await readFile(join(promptsDir, filename), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (role === "pr-writer") {
        result[role] = PR_WRITER_PROMPT_DEFAULT;
      } else {
        result[role] = PROMPT_FILES[filename as keyof typeof PROMPT_FILES] ?? "";
      }
    }
  }
  return result;
}

function describeAgentFailure(
  r: Awaited<ReturnType<typeof runPrWriter>> & { kind: Exclude<string, "ok"> },
): string {
  if (r.kind === "schema-failed") return `agent emitted invalid output (${r.zodError})`;
  if (r.kind === "runtime-failed") return `agent runtime ${r.runtimeStatus}`;
  return "unknown agent failure";
}

/**
 * Conservative single-quote-only shell quoting for the dry-run print. The
 * argv printed here is informational — users can paste it to re-run — so we
 * don't need POSIX-perfect quoting, only safety against accidental shell
 * interpretation when the title/body contains spaces, quotes, or newlines.
 */
function shellQuoteArgv(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

function shellQuote(s: string): string {
  if (s.length === 0) return "''";
  if (/^[A-Za-z0-9_\-./:=]+$/.test(s)) return s;
  // Single-quote wrap; escape embedded single quotes via the classic
  // close-quote / escaped-quote / reopen-quote trick.
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Default spawn implementation — exported so a focused test can exercise
 * it against a known-good binary (e.g. `/bin/echo`) without needing to
 * cover it from the main `prCommand` happy path (which always injects a
 * fake `spawnFn` to avoid shelling out to real `gh`).
 */
export const defaultSpawnFn: SpawnFn = async (argv) => {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
};
