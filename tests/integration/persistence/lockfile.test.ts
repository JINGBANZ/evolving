import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLock,
  isPidAlive,
  LockHeldError,
  readLock,
  releaseLock,
} from "../../../src/persistence/lockfile.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-lock-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

const sampleData = {
  pid: process.pid,
  startedAt: "2026-04-25T12:00:00Z",
  runId: "main",
};

// Sanity: confirm the dead-PID fixture used in stale-replacement tests really
// is dead on this machine before relying on it. /proc/sys/kernel/pid_max on
// every supported platform is well below this; a future kernel that raises it
// would invalidate the assumption — fail loudly here so tests don't pass for
// the wrong reason.
const DEAD_PID = 999_999_999;

describe("acquireLock / releaseLock", () => {
  test("DEAD_PID test fixture really is dead", () => {
    expect(isPidAlive(DEAD_PID)).toBe(false);
  });

  test("creates the lockfile when none exists", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, ".evolving", "lock");
      const result = await acquireLock(path, sampleData);
      expect(result.warningOnStale).toBeNull();
      expect(existsSync(path)).toBe(true);
      const written = JSON.parse(readFileSync(path, "utf8").trim());
      expect(written).toEqual(sampleData);
    });
  });

  test("creates parent dir as needed", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, ".evolving", "perf", "lock");
      await acquireLock(path, { ...sampleData, runId: "perf" });
      expect(existsSync(path)).toBe(true);
    });
  });

  test("releaseLock removes the file; idempotent on missing", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      await acquireLock(path, sampleData);
      await releaseLock(path);
      expect(existsSync(path)).toBe(false);
      // Idempotent: second release on missing file is a no-op.
      await releaseLock(path);
    });
  });

  test("throws LockHeldError when an existing lock has a live PID", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      await acquireLock(path, sampleData); // sample uses our own live PID
      let caught: LockHeldError | null = null;
      try {
        await acquireLock(path, sampleData);
      } catch (err) {
        caught = err as LockHeldError;
      }
      expect(caught).toBeInstanceOf(LockHeldError);
      expect(caught?.heldBy.pid).toBe(process.pid);
      expect(caught?.lockPath).toBe(path);
    });
  });

  test("replaces a stale lockfile (dead PID) with a warning", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      // DEAD_PID is asserted-dead at the top of this file; relying on it here
      // is safe because the sanity test above will fail loudly on any platform
      // where /proc/sys/kernel/pid_max climbs to or past that value.
      const dead = { ...sampleData, pid: DEAD_PID };
      writeFileSync(path, `${JSON.stringify(dead)}\n`);
      const result = await acquireLock(path, sampleData);
      expect(result.warningOnStale).toContain("replaced stale lockfile");
      expect(result.warningOnStale).toContain("999999999");
      const replaced = JSON.parse(readFileSync(path, "utf8").trim());
      expect(replaced.pid).toBe(process.pid);
    });
  });

  test("replaces an unparseable lockfile with a warning", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      writeFileSync(path, "not-json garbage");
      const result = await acquireLock(path, sampleData);
      expect(result.warningOnStale).toContain("unparseable");
    });
  });
});

describe("readLock", () => {
  test("returns null when the file does not exist", async () => {
    await withTempDir(async (dir) => {
      const result = await readLock(join(dir, "missing"));
      expect(result).toBeNull();
    });
  });

  test("returns null on malformed json", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      writeFileSync(path, "{ this is not json ");
      expect(await readLock(path)).toBeNull();
    });
  });

  test("returns null when fields are missing or wrong type", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      writeFileSync(path, JSON.stringify({ pid: "string-not-number" }));
      expect(await readLock(path)).toBeNull();
    });
  });

  test("returns LockData on a well-formed file", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lock");
      writeFileSync(path, `${JSON.stringify(sampleData)}\n`);
      expect(await readLock(path)).toEqual(sampleData);
    });
  });
});

describe("isPidAlive", () => {
  test("returns true for the current process PID", () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  test("returns false for a clearly-dead PID", () => {
    expect(isPidAlive(DEAD_PID)).toBe(false);
  });
});
