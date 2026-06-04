import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCycleEntry } from "../../../src/persistence/log-writer.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-logwrite-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

const baseFields = {
  duration_s: 60,
  tokens: { scout: 1000, worker: 5000, gatekeeper: 1500 },
  learnings: "ok",
};

function idle(cycle: number): CycleEntry {
  return {
    ...baseFields,
    status: "idle",
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
  };
}

describe("appendCycleEntry", () => {
  test("writes one JSONL line per call", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "evolving.log.jsonl");
      await appendCycleEntry(logPath, idle(1));
      await appendCycleEntry(logPath, idle(2));
      await appendCycleEntry(logPath, idle(3));
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      expect(lines.length).toBe(3);
      expect(JSON.parse(lines[0] ?? "").cycle).toBe(1);
      expect(JSON.parse(lines[2] ?? "").cycle).toBe(3);
    });
  });

  test("creates parent directory when it does not exist", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, ".evolving", "perf", "evolving.log.jsonl");
      expect(existsSync(join(dir, ".evolving"))).toBe(false);
      await appendCycleEntry(logPath, idle(1));
      expect(existsSync(logPath)).toBe(true);
    });
  });

  test("appends a trailing newline so cat-cat-able files concatenate cleanly", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      await appendCycleEntry(logPath, idle(1));
      const content = readFileSync(logPath, "utf8");
      expect(content.endsWith("\n")).toBe(true);
    });
  });

  test("accepts a keep entry with all required fields", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      const keep: CycleEntry = {
        ...baseFields,
        status: "keep",
        cycle: 1,
        timestamp: new Date(2026, 0, 1).toISOString(),
        commit: "abc123",
        task: "Add foo",
        description: "added foo",
        diffStats: {
          codeFilesChanged: ["src/foo.ts"],
          testFilesChanged: [],
          codeLinesAdded: 10,
          codeLinesRemoved: 0,
          testLinesAdded: 0,
          testLinesRemoved: 0,
          assertionsAdded: 0,
          assertionsRemoved: 0,
          testsDeleted: 0,
        },
      };
      await appendCycleEntry(logPath, keep);
      const parsed = JSON.parse(readFileSync(logPath, "utf8").trim());
      expect(parsed.status).toBe("keep");
      expect(parsed.commit).toBe("abc123");
    });
  });

  test("accepts a discard entry with reason field", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      const discard: CycleEntry = {
        ...baseFields,
        status: "discard",
        code: "rejected",
        cycle: 1,
        timestamp: new Date(2026, 0, 1).toISOString(),
        task: "Refactor X",
        reason: "test regression",
        phase: "gatekeeper",
        diffStats: {
          codeFilesChanged: [],
          testFilesChanged: [],
          codeLinesAdded: 0,
          codeLinesRemoved: 0,
          testLinesAdded: 0,
          testLinesRemoved: 0,
          assertionsAdded: 0,
          assertionsRemoved: 0,
          testsDeleted: 0,
        },
      };
      await appendCycleEntry(logPath, discard);
      const parsed = JSON.parse(readFileSync(logPath, "utf8").trim());
      expect(parsed.reason).toBe("test regression");
    });
  });

  test("accepts a failure-origin discard and rejects unknown phase", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      const failure: CycleEntry = {
        ...baseFields,
        status: "discard",
        code: "runtime_error",
        cycle: 1,
        timestamp: new Date(2026, 0, 1).toISOString(),
        task: null,
        reason: "boom",
        phase: "worker",
      };
      await appendCycleEntry(logPath, failure);
      // Unknown phase rejected.
      const bad = { ...failure, phase: "made-up" } as unknown as CycleEntry;
      expect(appendCycleEntry(logPath, bad)).rejects.toThrow();
    });
  });

  test("rejects malformed entries before writing anything", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      // status missing — discriminated union will reject
      const bad = { ...baseFields, cycle: 1, timestamp: "x" } as unknown as CycleEntry;
      expect(appendCycleEntry(logPath, bad)).rejects.toThrow();
      expect(existsSync(logPath)).toBe(false);
    });
  });
});
