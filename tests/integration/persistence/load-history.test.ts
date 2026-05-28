import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHistory } from "../../../src/persistence/load-history.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-load-history-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

const idleEntry: CycleEntry = {
  cycle: 1,
  timestamp: "2026-04-25T10:00:00Z",
  status: "idle",
  duration_s: 5,
  tokens: { scout: 100, worker: 0, gatekeeper: 0 },
  learnings: "nothing surfaced",
};

const keepEntry: CycleEntry = {
  cycle: 2,
  timestamp: "2026-04-25T10:05:00Z",
  status: "keep",
  duration_s: 60,
  tokens: { scout: 100, worker: 200, gatekeeper: 80 },
  commit: "abc123",
  task: "Add empty-input regression test",
  description: "test added",
  diffStats: {
    codeFilesChanged: [],
    testFilesChanged: ["src/parser.test.ts"],
    codeLinesAdded: 0,
    codeLinesRemoved: 0,
    testLinesAdded: 8,
    testLinesRemoved: 0,
    assertionsAdded: 1,
    assertionsRemoved: 0,
    testsDeleted: 0,
  },
  learnings: "regression test pattern works",
};

describe("loadHistory", () => {
  test("returns empty on missing file (first-run case)", async () => {
    await withTempDir(async (dir) => {
      const result = await loadHistory(join(dir, "nope.jsonl"));
      expect(result.entries).toEqual([]);
      expect(result.malformedSkipped).toBe(0);
    });
  });

  test("loads valid entries in order; ignores blank lines", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "log.jsonl");
      writeFileSync(
        path,
        [JSON.stringify(idleEntry), "", JSON.stringify(keepEntry), ""].join("\n"),
      );
      const result = await loadHistory(path);
      expect(result.entries).toHaveLength(2);
      expect(result.entries[0]?.cycle).toBe(1);
      expect(result.entries[1]?.cycle).toBe(2);
      expect(result.malformedSkipped).toBe(0);
    });
  });

  test("counts malformed JSON lines without aborting", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "log.jsonl");
      writeFileSync(
        path,
        [JSON.stringify(idleEntry), "{ not json", JSON.stringify(keepEntry)].join("\n"),
      );
      const result = await loadHistory(path);
      expect(result.entries).toHaveLength(2);
      expect(result.malformedSkipped).toBe(1);
    });
  });

  test("counts schema-invalid lines without aborting", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "log.jsonl");
      writeFileSync(
        path,
        [
          JSON.stringify(idleEntry),
          // Missing required fields — parses as JSON but fails Zod.
          JSON.stringify({ status: "keep", cycle: "not a number" }),
          JSON.stringify(keepEntry),
        ].join("\n"),
      );
      const result = await loadHistory(path);
      expect(result.entries).toHaveLength(2);
      expect(result.malformedSkipped).toBe(1);
    });
  });

  test("rethrows a non-ENOENT read error instead of treating it as first-run", async () => {
    await withTempDir(async (dir) => {
      // Reading a directory as a file throws EISDIR — a non-ENOENT error.
      // Only ENOENT (a missing file) is the first-run case; anything else
      // must propagate rather than be swallowed as an empty history.
      let caught: { code?: string } | undefined;
      try {
        await loadHistory(dir);
      } catch (err) {
        caught = err as { code?: string };
      }
      expect(caught?.code).toBe("EISDIR");
    });
  });
});
