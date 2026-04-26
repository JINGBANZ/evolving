import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyCommand } from "../../../src/cli/history.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

function withTempDir(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-history-"));
  return fn(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const emptyDiff = {
  codeFilesChanged: [],
  testFilesChanged: [],
  codeLinesAdded: 0,
  codeLinesRemoved: 0,
  testLinesAdded: 0,
  testLinesRemoved: 0,
  assertionsAdded: 0,
  assertionsRemoved: 0,
  testsDeleted: 0,
};

function keepEntry(cycle: number, task: string): CycleEntry {
  return {
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
    status: "keep",
    duration_s: 60,
    tokens: { scout: 100, worker: 800, gatekeeper: 100 },
    commit: `abc${cycle}`,
    task,
    description: `did ${task}`,
    diffStats: emptyDiff,
    learnings: "n/a",
  };
}

function writeLog(logPath: string, entries: CycleEntry[]): void {
  mkdirSync(join(logPath, ".."), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  writeFileSync(logPath, body);
}

describe("historyCommand", () => {
  test('default tag — reads `evolving.log.jsonl` and prints "no cycles yet" when missing', async () => {
    await withTempDir(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await historyCommand({ cwd }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("no cycles yet");
    });
  });

  test("default tag — prints rendered table for cycles in evolving.log.jsonl", async () => {
    await withTempDir(async (cwd) => {
      const logPath = join(cwd, "evolving.log.jsonl");
      writeLog(logPath, [keepEntry(1, "task one"), keepEntry(2, "task two")]);

      const { io, lines } = captureIO();
      const r = await historyCommand({ cwd }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("task one");
      expect(out).toContain("task two");
      expect(out).toContain("2 cycles shown");
    });
  });

  test("named tag — reads `.evolving/<tag>/evolving.log.jsonl`", async () => {
    await withTempDir(async (cwd) => {
      const logPath = join(cwd, ".evolving", "experiment", "evolving.log.jsonl");
      writeLog(logPath, [keepEntry(1, "tagged task")]);

      const { io, lines } = captureIO();
      const r = await historyCommand({ cwd, tag: "experiment" }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("tagged task");
    });
  });

  test("--since filters out earlier cycles; --all overrides default 50-cycle window", async () => {
    await withTempDir(async (cwd) => {
      const logPath = join(cwd, "evolving.log.jsonl");
      const entries: CycleEntry[] = [];
      for (let i = 1; i <= 60; i++) entries.push(keepEntry(i, `t${i}`));
      writeLog(logPath, entries);

      const { io: io1, lines: l1 } = captureIO();
      await historyCommand({ cwd, since: 55 }, io1);
      const out1 = l1.join("\n");
      expect(out1).not.toContain(" t1 ");
      expect(out1).toContain("t55");
      expect(out1).toContain("t60");

      const { io: io2, lines: l2 } = captureIO();
      await historyCommand({ cwd, all: true }, io2);
      const out2 = l2.join("\n");
      expect(out2).toContain("60 cycles shown");
    });
  });

  test("surfaces a count when malformed lines are skipped", async () => {
    await withTempDir(async (cwd) => {
      const logPath = join(cwd, "evolving.log.jsonl");
      const good = JSON.stringify(keepEntry(1, "good task"));
      const malformed = "{ this is not json";
      writeLog(logPath, []); // create dir
      writeFileSync(logPath, `${good}\n${malformed}\n`);

      const { io, lines } = captureIO();
      const r = await historyCommand({ cwd }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toMatch(/skipped 1 malformed/);
      expect(out).toContain("good task");
    });
  });
});
