/**
 * `evolving uninstall` — explicit cleanup of a single run per spec §3.4 / §5.2.
 *
 * Refuses if the run holds a live lock; a stale lock is allowed (the original
 * holder is dead and left state behind, which is exactly what uninstall is
 * for). On success: removes the run's git worktree + per-run branch via
 * `removeWorktree` (idempotent), then `rm -rf`s the per-run state directory
 * under `.evolving/runs/<runId>/`.
 *
 * Idempotency: re-running against an already-removed run returns
 * `run-not-found` (the run dir is gone, so `resolveRun` no longer enumerates
 * it). Callers should treat that as a no-op success at the script level.
 */

import { rmSync } from "node:fs";
import { removeWorktree } from "../git/worktree.js";
import { isPidAlive, readLock } from "../persistence/lockfile.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";

export interface UninstallCommandOptions {
  cwd: string;
  run?: string;
  label?: string;
}

export interface UninstallCommandIO {
  print: (line: string) => void;
}

export type UninstallCommandExit =
  | { kind: "ok"; runId: string }
  | { kind: "lock-held"; reason: string }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

export async function uninstallCommand(
  opts: UninstallCommandOptions,
  io: UninstallCommandIO,
): Promise<UninstallCommandExit> {
  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });
  if (result.kind === "ambiguous") {
    const lines = result.runs.map((r) => (r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`));
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: result.runs };
  }
  if (result.kind === "not-found") {
    return { kind: "run-not-found", reason: result.reason };
  }

  const runId = result.run.runId;
  const paths = resolveRunPaths(opts.cwd, runId);

  const lock = await readLock(paths.lockFile);
  if (lock && isPidAlive(lock.pid)) {
    return {
      kind: "lock-held",
      reason: `run ${runId} is held by live PID ${lock.pid}; stop the running process first`,
    };
  }

  await removeWorktree({ repoRoot: opts.cwd, runId });
  rmSync(paths.runDir, { recursive: true, force: true });

  io.print(`uninstalled run ${runId}`);
  return { kind: "ok", runId };
}
