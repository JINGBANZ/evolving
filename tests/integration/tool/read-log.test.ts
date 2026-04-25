import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CycleEntry } from "../../../src/schema/log-entry.js";
import { createReadLog } from "../../../src/tool/read-log.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-readlog-"));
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

function keep(cycle: number, task: string): CycleEntry {
  return {
    ...baseFields,
    status: "keep",
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
    commit: `abc${cycle}`,
    task,
    description: `did ${task}`,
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
}

function idle(cycle: number): CycleEntry {
  return {
    ...baseFields,
    status: "idle",
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
  };
}

function writeJsonl(path: string, entries: CycleEntry[]): void {
  writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

describe("readLog tool (factory)", () => {
  test("returns most recent first and clips at limit", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      writeJsonl(logPath, [keep(1, "first"), keep(2, "second"), keep(3, "third")]);
      const tool = createReadLog({ logPath, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 2 }, { cwd: dir });
      expect(r.isError).toBe(false);
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(2);
      expect(body[0].cycle).toBe(3);
      expect(body[1].cycle).toBe(2);
    });
  });

  test("clamps limit to maxWindowSize and notes it in the header", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      writeJsonl(logPath, [keep(1, "x"), keep(2, "y"), keep(3, "z")]);
      const tool = createReadLog({ logPath, maxWindowSize: 2 });
      const r = await tool.execute({ limit: 100 }, { cwd: dir });
      expect(r.data).toContain("limit clamped to 2");
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(2);
    });
  });

  test("filters by status", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      writeJsonl(logPath, [keep(1, "k1"), idle(2), keep(3, "k3")]);
      const tool = createReadLog({ logPath, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10, status: "keep" }, { cwd: dir });
      expect(r.data).toContain("status='keep'");
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(2);
      expect(body.every((e: CycleEntry) => e.status === "keep")).toBe(true);
    });
  });

  test("returns empty array when log file does not exist", async () => {
    await withTempDir(async (dir) => {
      const tool = createReadLog({ logPath: join(dir, "missing.jsonl"), maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10 }, { cwd: dir });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("does not exist yet");
      expect(r.data).toContain("[]");
    });
  });

  test("skips malformed JSON lines and reports the count", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      const good = JSON.stringify(keep(1, "ok"));
      writeFileSync(logPath, `${good}\nthis is not json\n${JSON.stringify(keep(2, "ok2"))}\n`);
      const tool = createReadLog({ logPath, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10 }, { cwd: dir });
      expect(r.data).toContain("1 malformed line skipped");
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(2);
    });
  });

  test("skips schema-failing entries", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      const bad = JSON.stringify({ status: "made-up", cycle: 99 });
      writeFileSync(logPath, `${bad}\n${JSON.stringify(keep(1, "ok"))}\n`);
      const tool = createReadLog({ logPath, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10 }, { cwd: dir });
      expect(r.data).toContain("1 malformed line skipped");
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(1);
    });
  });

  test("ignores blank lines without counting them as malformed", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      writeFileSync(logPath, `\n${JSON.stringify(keep(1, "ok"))}\n\n\n`);
      const tool = createReadLog({ logPath, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10 }, { cwd: dir });
      expect(r.data).not.toContain("malformed");
    });
  });

  test("returns isError when read fails for a non-ENOENT reason", async () => {
    await withTempDir(async (dir) => {
      // Pass a directory as the log path → readFile EISDIR.
      const tool = createReadLog({ logPath: dir, maxWindowSize: 20 });
      const r = await tool.execute({ limit: 10 }, { cwd: dir });
      expect(r.isError).toBe(true);
    });
  });

  test("header surfaces all signals at once when clamp + filter + malformed all apply", async () => {
    await withTempDir(async (dir) => {
      const logPath = join(dir, "log.jsonl");
      writeFileSync(
        logPath,
        [
          JSON.stringify(keep(1, "k1")),
          JSON.stringify(idle(2)),
          "garbage-not-json",
          JSON.stringify(keep(3, "k3")),
        ].join("\n"),
      );
      const tool = createReadLog({ logPath, maxWindowSize: 1 });
      const r = await tool.execute({ limit: 50, status: "keep" }, { cwd: dir });
      expect(r.data).toContain("status='keep'");
      expect(r.data).toContain("limit clamped to 1");
      expect(r.data).toContain("1 malformed line skipped");
      const body = JSON.parse(r.data.split("\n").slice(1).join("\n"));
      expect(body.length).toBe(1);
      expect(body[0].cycle).toBe(3);
    });
  });

  test("schema rejects status values not in the enum", () => {
    expect(
      createReadLog({ logPath: "x", maxWindowSize: 20 }).inputSchema.safeParse({
        limit: 1,
        status: "wat",
      }).success,
    ).toBe(false);
  });
});
