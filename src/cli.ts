#!/usr/bin/env node

import { createRequire } from "node:module";
import { dashboardCommand } from "./cli/dashboard.js";
import { historyCommand } from "./cli/history.js";
import { initCommand } from "./cli/init.js";
import { listCommand } from "./cli/list.js";
import { prCommand } from "./cli/pr.js";
import { retrospectCommand } from "./cli/retrospect.js";
import { runCommand } from "./cli/run.js";
import { uninstallCommand } from "./cli/uninstall.js";
import { assertInsideGitRepo, NotAGitRepoError } from "./git/run-git.js";
import { errorMessage } from "./util/errors.js";

const { version: VERSION } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};
const REPO = "https://github.com/JINGBANZ/evolving";

const args = process.argv.slice(2);
const command = args[0];

if (!command || command === "--help" || command === "-h") {
  printHelp();
  process.exit(0);
}

if (command === "--version" || command === "-v") {
  console.log(VERSION);
  process.exit(0);
}

const restArgs = args.slice(1);
const run = readFlagValue(restArgs, "--run");
const once = restArgs.includes("--once");
const all = restArgs.includes("--all");
const sinceRaw = readFlagValue(restArgs, "--since");
const since = sinceRaw === undefined ? undefined : Number(sinceRaw);
const base = readFlagValue(restArgs, "--base");
const dryRun = restArgs.includes("--dry-run");
const portRaw = readFlagValue(restArgs, "--port");
const port = portRaw === undefined ? undefined : Number(portRaw);
const host = readFlagValue(restArgs, "--host");
const io = { print: (line: string) => console.log(line) };

const cwd = process.cwd();

const dispatch = async (): Promise<never> => {
  try {
    await assertInsideGitRepo(cwd);
  } catch (err) {
    if (err instanceof NotAGitRepoError) {
      console.error(`${command} aborted: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  if (command === "init") {
    const r = await initCommand({ cwd }, io);
    if (r.kind === "ok") {
      io.print(`init complete: runId=${r.runId} worktree=${r.worktreePath} branch=${r.branch}`);
      process.exit(0);
    }
    console.error(`init failed: ${r.reason}`);
    process.exit(1);
  }
  if (command === "pr") {
    const r = await prCommand({ cwd, run, base, dryRun }, io);
    if (r.kind === "ok" || r.kind === "ok-dry-run") process.exit(0);
    if (r.kind === "aborted") {
      // SIGINT-style cancellation — print already happened in prCommand.
      // Exit 130 mirrors the convention for "terminated by Ctrl+C".
      process.exit(130);
    }
    if (
      r.kind === "run-not-found" ||
      r.kind === "run-ambiguous" ||
      r.kind === "config-error" ||
      r.kind === "no-commits" ||
      r.kind === "fetch-failed" ||
      r.kind === "rebase-failed" ||
      r.kind === "gh-missing" ||
      r.kind === "push-failed" ||
      r.kind === "gh-failed" ||
      r.kind === "agent-failed"
    ) {
      // Reason text was already printed by prCommand; just exit non-zero.
      process.exit(1);
    }
    const _exhaustive: never = r;
    console.error(`pr produced an unrecognized exit kind: ${JSON.stringify(_exhaustive)}`);
    process.exit(1);
  }
  if (command === "retrospect") {
    const r = await retrospectCommand({ cwd, run }, io);
    if (r.kind === "ok") process.exit(0);
    if (r.kind === "run-not-found" || r.kind === "run-ambiguous") {
      console.error(`retrospect aborted: ${r.reason}`);
      process.exit(1);
    }
    // `agent-error` and `config-error` already printed a human-readable line.
    process.exit(1);
  }
  if (command === "history") {
    if (sinceRaw !== undefined && !Number.isFinite(since)) {
      console.error(`history: --since requires a number, got '${sinceRaw}'`);
      process.exit(1);
    }
    const r = await historyCommand({ cwd, run, all, since }, io);
    if (r.kind === "ok") process.exit(0);
    if (r.kind === "run-not-found" || r.kind === "run-ambiguous") {
      console.error(`history aborted: ${r.reason}`);
      process.exit(1);
    }
    const _exhaustive: never = r;
    console.error(`history produced an unrecognized exit kind: ${JSON.stringify(_exhaustive)}`);
    process.exit(1);
  }
  if (command === "run") {
    const r = await runCommand({ cwd, run, once }, io);
    if (r.kind === "ok") {
      io.print(`run complete: ${r.cyclesRan} cycle(s)`);
      process.exit(0);
    }
    if (r.kind === "stopped") {
      io.print(`stopped after ${r.cyclesRan} cycle(s): ${r.reason}`);
      process.exit(0);
    }
    if (r.kind === "stopped-by-user") {
      // POSIX convention: 128 + SIGINT(2) = 130 for "terminated by Ctrl+C".
      // Both graceful and hard paths share the code; `reason` distinguishes
      // them in the printed line for users and in logs for scripts that read
      // stderr.
      io.print(`run stopped by user (${r.reason}): ${r.cyclesRan} cycle(s) completed`);
      process.exit(130);
    }
    if (
      r.kind === "lock-held" ||
      r.kind === "branch-error" ||
      r.kind === "dirty-tree" ||
      r.kind === "config-error" ||
      r.kind === "preflight-test-failed" ||
      r.kind === "run-not-found" ||
      r.kind === "run-ambiguous"
    ) {
      console.error(`run aborted: ${r.reason}`);
      process.exit(1);
    }
    // Exhaustiveness: a new RunCommandExit kind that isn't handled above
    // gets caught at compile time + crashes loudly at runtime.
    const _exhaustive: never = r;
    console.error(`run produced an unrecognized exit kind: ${JSON.stringify(_exhaustive)}`);
    process.exit(1);
  }
  if (command === "dashboard") {
    if (portRaw !== undefined && !Number.isFinite(port)) {
      console.error(`dashboard: --port requires a number, got '${portRaw}'`);
      process.exit(1);
    }
    const r = await dashboardCommand({ cwd, run, port, host }, io);
    if (r.kind === "ok") process.exit(0);
    if (r.kind === "run-not-found" || r.kind === "run-ambiguous") {
      console.error(`dashboard aborted: ${r.reason}`);
      process.exit(1);
    }
    const _exhaustive: never = r;
    console.error(`dashboard produced an unrecognized exit kind: ${JSON.stringify(_exhaustive)}`);
    process.exit(1);
  }
  if (command === "list") {
    await listCommand({ cwd }, io);
    process.exit(0);
  }
  if (command === "uninstall") {
    const r = await uninstallCommand({ cwd, run }, io);
    if (r.kind === "ok") process.exit(0);
    if (r.kind === "lock-held" || r.kind === "run-not-found" || r.kind === "run-ambiguous") {
      console.error(`uninstall aborted: ${r.reason}`);
      process.exit(1);
    }
    const _exhaustive: never = r;
    console.error(`uninstall produced an unrecognized exit kind: ${JSON.stringify(_exhaustive)}`);
    process.exit(1);
  }
  console.error(`evolving: '${command}' is not implemented yet.`);
  console.error(`Early preview release — see ${REPO} for design and status.`);
  process.exit(1);
};

dispatch().catch((err: unknown) => {
  console.error(`unexpected error: ${errorMessage(err)}`);
  process.exit(1);
});

function readFlagValue(arr: string[], flag: string): string | undefined {
  const i = arr.indexOf(flag);
  if (i === -1) return undefined;
  return arr[i + 1];
}

function printHelp(): void {
  process.stdout.write(
    `evolving v${VERSION}\n` +
      `\n` +
      `An autonomous CLI that iterates on a codebase toward a user-defined goal.\n` +
      `\n` +
      `Commands:\n` +
      `  evolving init\n` +
      `      Scaffold config + prompts and provision a fresh per-run worktree\n` +
      `      under .evolving/runs/<runId>/. Prints the runId on success.\n` +
      `\n` +
      `  evolving run [--run <runId>] [--once]\n` +
      `      Run the cycle loop against an existing run. Auto-resolves a\n` +
      `      single existing run when no selector is passed. --once exits\n` +
      `      after one cycle.\n` +
      `\n` +
      `  evolving history [--run <runId>] [--all] [--since <cycle>]\n` +
      `      Show per-cycle outcomes — table + summary footer + sparklines.\n` +
      `      Default shows the last 50 cycles.\n` +
      `\n` +
      `  evolving dashboard [--run <runId>] [--port <port>] [--host <addr>]\n` +
      `      Serve a read-only live browser view of the run's cycle log,\n` +
      `      auto-updating as cycles complete (SSE). Binds 127.0.0.1:4317 by\n` +
      `      default; on a VPS, view it from your desktop over an SSH tunnel.\n` +
      `\n` +
      `  evolving retrospect [--run <runId>]\n` +
      `      Off-pipeline analysis of recent cycles. Writes a markdown\n` +
      `      artifact under .evolving/retrospectives/ with proposed prompt edits.\n` +
      `\n` +
      `  evolving pr [--run <runId>] [--base <branch>] [--dry-run]\n` +
      `      Draft a PR title + body from the run's commits via the pr-writer\n` +
      `      agent, then open the PR with \`gh pr create\`. Default --base is\n` +
      `      'main'. --dry-run prints the draft without pushing or invoking gh.\n` +
      `\n` +
      `  evolving list\n` +
      `      Per-run summary table — runId, lock state, branch HEAD,\n` +
      `      last-cycle status, recent violation count. Auto-cleans orphan run\n` +
      `      directories (no live lock and no worktree).\n` +
      `\n` +
      `  evolving uninstall [--run <runId>]\n` +
      `      Remove the run's worktree, per-run branch, and per-run state\n` +
      `      directory. Refuses if a live process holds the run's lock.\n` +
      `\n` +
      `See ${REPO} for design and status.\n`,
  );
}
