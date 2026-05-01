/**
 * `evolving list` — per-spec §5.2/§5.3 enumeration of every run under
 * `<userRepoRoot>/.evolving/runs/`. For each surviving run, the table
 * shows runId, label, lock state, branch HEAD (first 7 chars), the most
 * recent cycle status, and the most recent cycle's violation count.
 *
 * Spec §2.3 also makes `evolving list` the canonical place to clean up
 * orphan run directories: a `runs/<runId>/` with no live lock and no
 * registered worktree on disk is `rm -rf`'d before the table is rendered,
 * with a one-line stderr notice per orphan.
 *
 * The renderer (`renderRunsList`) is a pure function and exported so unit
 * tests can exercise the table layout directly without touching git.
 */

import { rmSync } from "node:fs";
import { listEvolvingWorktrees } from "../git/worktree.js";
import { loadHistory } from "../persistence/load-history.js";
import { isPidAlive, readLock } from "../persistence/lockfile.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { listRuns } from "../persistence/run-registry.js";

export interface ListCommandOptions {
  cwd: string;
}

export interface ListCommandIO {
  print: (line: string) => void;
}

export type ListCommandExit = { kind: "ok" };

export interface RunListRecord {
  runId: string;
  label: string | undefined;
  lock: LockState;
  head: string | undefined;
  lastCycle: string | undefined;
  violations: number | undefined;
}

export type LockState = { kind: "live"; pid: number } | { kind: "stale" } | { kind: "none" };

export async function listCommand(
  opts: ListCommandOptions,
  io: ListCommandIO,
): Promise<ListCommandExit> {
  const all = await listRuns(opts.cwd);
  const worktrees = await listEvolvingWorktrees(opts.cwd);
  const worktreesById = new Map(worktrees.map((w) => [w.runId, w]));

  const survivors: RunListRecord[] = [];
  for (const run of all) {
    const paths = resolveRunPaths(opts.cwd, run.runId);
    const lockData = await readLock(paths.lockFile);
    const lockState: LockState = lockData
      ? isPidAlive(lockData.pid)
        ? { kind: "live", pid: lockData.pid }
        : { kind: "stale" }
      : { kind: "none" };
    const worktree = worktreesById.get(run.runId);

    if (lockState.kind !== "live" && !worktree) {
      rmSync(paths.runDir, { recursive: true, force: true });
      console.error(`evolving list: cleaned orphan run ${run.runId} (no live lock, no worktree)`);
      continue;
    }

    const loaded = await loadHistory(paths.logFile);
    const last = loaded.entries[loaded.entries.length - 1];
    survivors.push({
      runId: run.runId,
      label: run.label,
      lock: lockState,
      head: worktree?.head,
      lastCycle: last?.status,
      violations: last?.violations?.total,
    });
  }

  if (survivors.length === 0) {
    io.print("no runs yet — run `evolving init` to create one.\n");
    return { kind: "ok" };
  }

  io.print(renderRunsList(survivors));
  return { kind: "ok" };
}

const COLS = {
  runId: "RunId",
  label: "Label",
  lock: "Lock",
  head: "Branch HEAD",
  lastCycle: "Last cycle",
  violations: "Violations",
} as const;

export function renderRunsList(records: readonly RunListRecord[]): string {
  const rows = records.map((r) => ({
    runId: r.runId,
    label: r.label ?? "—",
    lock: formatLock(r.lock),
    head: r.head ? r.head.slice(0, 7) : "—",
    lastCycle: r.lastCycle ?? "—",
    violations: r.violations === undefined ? "—" : String(r.violations),
  }));

  const widths = {
    runId: maxWidth(
      COLS.runId,
      rows.map((r) => r.runId),
    ),
    label: maxWidth(
      COLS.label,
      rows.map((r) => r.label),
    ),
    lock: maxWidth(
      COLS.lock,
      rows.map((r) => r.lock),
    ),
    head: maxWidth(
      COLS.head,
      rows.map((r) => r.head),
    ),
    lastCycle: maxWidth(
      COLS.lastCycle,
      rows.map((r) => r.lastCycle),
    ),
    violations: maxWidth(
      COLS.violations,
      rows.map((r) => r.violations),
    ),
  };

  const header = formatRow(
    {
      runId: COLS.runId,
      label: COLS.label,
      lock: COLS.lock,
      head: COLS.head,
      lastCycle: COLS.lastCycle,
      violations: COLS.violations,
    },
    widths,
  );
  const sep = formatRow(
    {
      runId: "-".repeat(widths.runId),
      label: "-".repeat(widths.label),
      lock: "-".repeat(widths.lock),
      head: "-".repeat(widths.head),
      lastCycle: "-".repeat(widths.lastCycle),
      violations: "-".repeat(widths.violations),
    },
    widths,
  );
  const body = rows.map((r) => formatRow(r, widths));

  return [header, sep, ...body].join("\n");
}

function formatLock(lock: LockState): string {
  switch (lock.kind) {
    case "live":
      return `live (PID ${lock.pid})`;
    case "stale":
      return "stale";
    case "none":
      return "—";
    default: {
      const _exhaustive: never = lock;
      return _exhaustive;
    }
  }
}

function maxWidth(header: string, cells: readonly string[]): number {
  let w = header.length;
  for (const c of cells) if (c.length > w) w = c.length;
  return w;
}

interface Row {
  runId: string;
  label: string;
  lock: string;
  head: string;
  lastCycle: string;
  violations: string;
}

function formatRow(row: Row, widths: Record<keyof Row, number>): string {
  return [
    row.runId.padEnd(widths.runId, " "),
    row.label.padEnd(widths.label, " "),
    row.lock.padEnd(widths.lock, " "),
    row.head.padEnd(widths.head, " "),
    row.lastCycle.padEnd(widths.lastCycle, " "),
    row.violations.padEnd(widths.violations, " "),
  ].join("  ");
}
