/**
 * Resolves the on-disk paths used per run, matching the file layout in
 * `wiki/specification.md` §11.
 *
 * Each run is keyed by an opaque `runId` (8 hex chars from
 * `crypto.randomBytes(4)` per the worktree-sandbox design). Per-run state
 * lives under `.evolving/runs/<runId>/`, the run's git worktree lives under
 * `.evolving/worktrees/<runId>/`, and the shared `prompts/` and
 * `retrospectives/` directories sit at the `.evolving/` root and are
 * independent of `runId`.
 *
 * Pure path resolver: no I/O, no validation, no filesystem touches.
 */

import { join } from "node:path";

export interface RunPaths {
  /** The user repo root (the directory containing `.evolving/`). */
  userRepoRoot: string;
  /** The opaque run identifier. */
  runId: string;
  /** Per-run state directory: `.evolving/runs/<runId>/`. */
  runDir: string;
  /** PID-keyed lockfile for this run. Gitignored. */
  lockFile: string;
  /** Append-only cycle log JSONL for this run. Gitignored. */
  logFile: string;
  /** Optional human-readable alias for this run (single line). Gitignored. */
  labelFile: string;
  /** SHA-256 of the last successfully-installed marker file. Gitignored. */
  lastInstall: string;
  /** Per-run sandbox-violation records. Gitignored. */
  violationsDir: string;
  /**
   * Sandbox-private `$HOME` for this run's agent processes. Pre-created at
   * init time and reused across cycles so toolchain caches (e.g. `~/.bun`,
   * `~/.cache`) persist. Lives in the gitignored `.evolving/runs/<runId>/`
   * tree so it never appears in the worktree's `git status`.
   */
  sandboxHomeDir: string;
  /**
   * Sandbox-private `$TMPDIR` for this run's agent processes. macOS toolchains
   * (notably bun) probe TMPDIR before they'll write into it, so the dir is
   * pre-created at init time. Same per-run gitignored location as
   * `sandboxHomeDir` — outside the worktree by design.
   */
  sandboxTmpDir: string;
  /** This run's git worktree checkout: `.evolving/worktrees/<runId>/`. */
  worktreeDir: string;
  /** Shared per-agent system prompts. Tracked. Run-independent. */
  promptsDir: string;
  /**
   * Shared per-phase skills root: `.evolving/skills/<phase>/`. Tracked.
   * Run-independent. A skill dropped under `scout/`, `worker/`, or
   * `gatekeeper/` is attached to that phase by location alone — there is no
   * config block (see ADR 033). Lives at the `.evolving/` root (not inside a
   * worktree), so adapters reference it by absolute path.
   */
  skillsDir: string;
  /** Retrospector output (markdown). Gitignored. Run-independent. */
  retrospectivesDir: string;
}

export function resolveRunPaths(userRepoRoot: string, runId: string): RunPaths {
  const evolving = join(userRepoRoot, ".evolving");
  const runDir = join(evolving, "runs", runId);
  return {
    userRepoRoot,
    runId,
    runDir,
    lockFile: join(runDir, "lock"),
    logFile: join(runDir, "log.jsonl"),
    labelFile: join(runDir, "label"),
    lastInstall: join(runDir, "last-install"),
    violationsDir: join(runDir, "violations"),
    sandboxHomeDir: join(runDir, "sandbox-home"),
    sandboxTmpDir: join(runDir, "sandbox-tmp"),
    worktreeDir: join(evolving, "worktrees", runId),
    promptsDir: join(evolving, "prompts"),
    skillsDir: join(evolving, "skills"),
    retrospectivesDir: join(evolving, "retrospectives"),
  };
}
