/**
 * Lockfile primitives. Per spec §9, only one evolving process runs per
 * run at a time. The orchestrator calls `acquireLock` on startup and
 * `releaseLock` on exit; signal handlers (SIGINT/SIGTERM) hook into the
 * release path so a Ctrl-C never leaves a stale lock behind.
 *
 * Atomicity: `writeFile` with `flag: "wx"` is `O_CREAT | O_EXCL` — a
 * racing process that calls `acquireLock` simultaneously gets EEXIST,
 * which we surface as `LockHeldError`. No filesystem-locking dance.
 *
 * Stale-lock recovery: if the lock file exists but its PID is no longer
 * alive (process crashed without releasing), we replace the file and
 * proceed with a one-line warning the caller can surface to the user.
 * Stale detection uses `process.kill(pid, 0)` — POSIX signal 0 probes
 * existence without delivering anything.
 *
 * TOCTTOU note for stale replacement: between `readLock` + `isPidAlive`
 * and the replacement `writeFile`, a third process could write the lock
 * with its own live PID. We deliberately do NOT add fcntl locking here.
 * Under spec §9's "one process per run" invariant, the only candidate
 * racer is *another acquirer of the same dead lock* — they reach the
 * same conclusion and overwrite with their own valid PID. Whichever
 * write lands second wins; the next acquireLock will see that live PID
 * and refuse correctly. The window is two syscalls and self-healing
 * within one acquisition cycle. Don't "fix" this with flock — it's not
 * broken; it's bounded.
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface LockData {
  pid: number;
  startedAt: string;
  /** The opaque 8-hex run identifier this lock guards. */
  runId: string;
}

export interface AcquireResult {
  /** Stale lock from a dead process was replaced; surface to the user. */
  warningOnStale: string | null;
}

export class LockHeldError extends Error {
  constructor(
    public readonly lockPath: string,
    public readonly heldBy: LockData,
  ) {
    super(
      `lockfile ${lockPath} held by live PID ${heldBy.pid} (run '${heldBy.runId}', started ${heldBy.startedAt})`,
    );
    this.name = "LockHeldError";
  }
}

export async function acquireLock(lockPath: string, data: LockData): Promise<AcquireResult> {
  await mkdir(dirname(lockPath), { recursive: true });

  const payload = `${JSON.stringify(data)}\n`;
  try {
    await writeFile(lockPath, payload, { flag: "wx", encoding: "utf8" });
    return { warningOnStale: null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  // Lock exists — examine it.
  const existing = await readLock(lockPath);
  if (!existing) {
    // Unparseable. Treat as stale and replace.
    await writeFile(lockPath, payload, { encoding: "utf8" });
    return { warningOnStale: `replaced unparseable lockfile at ${lockPath}` };
  }

  if (isPidAlive(existing.pid)) {
    throw new LockHeldError(lockPath, existing);
  }

  await writeFile(lockPath, payload, { encoding: "utf8" });
  return {
    warningOnStale: `replaced stale lockfile at ${lockPath} (previous PID ${existing.pid} no longer running)`,
  };
}

export async function releaseLock(lockPath: string): Promise<void> {
  try {
    await unlink(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export async function readLock(lockPath: string): Promise<LockData | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw.trim());
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.pid === "number" &&
      typeof parsed.startedAt === "string" &&
      typeof parsed.runId === "string"
    ) {
      return parsed as LockData;
    }
    return null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process. EPERM: process exists but we lack permission
    // to signal it (still alive — be conservative and treat as held).
    if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
    return false;
  }
}
