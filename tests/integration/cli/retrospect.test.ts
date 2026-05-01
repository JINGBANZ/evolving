import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import { retrospectCommand } from "../../../src/cli/retrospect.js";
import type { RetrospectorOutput } from "../../../src/schema/agent-output.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";

function withTempDir(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-retrospect-"));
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

function keepEntry(cycle: number): CycleEntry {
  return {
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
    status: "keep",
    duration_s: 60,
    tokens: { scout: 100, worker: 800, gatekeeper: 100 },
    commit: `abc${cycle}`,
    task: `task ${cycle}`,
    description: "did it",
    diffStats: emptyDiff,
    learnings: "n/a",
  };
}

function discardEntry(cycle: number, reason: string): CycleEntry {
  return {
    cycle,
    timestamp: new Date(2026, 0, cycle).toISOString(),
    status: "discard",
    duration_s: 60,
    tokens: { scout: 100, worker: 800, gatekeeper: 100 },
    task: `task ${cycle}`,
    reason,
    diffStats: emptyDiff,
    learnings: "n/a",
  };
}

function writeBaseConfig(cwd: string, windowSize = 10): void {
  const cfg = {
    version: 1,
    goal: "test goal",
    boundaries: {
      protectedPaths: [],
      allowedFileExtensions: [".ts"],
      allowDelete: false,
      allowedCommands: [],
      testFilePatterns: ["*.test.ts"],
    },
    testing: { command: "bun test", coverageThreshold: 0 },
    runtime: {
      backend: "claude-cli",
      timeoutMinutes: 30,
      timeBudget: { scout: 1, worker: 2, gatekeeper: 1 },
    },
    safety: { maxCyclesWithoutProgress: 10, maxTokensPerCycle: 100000, maxTotalTokens: 1000000 },
    retrospect: { windowSize },
    metrics: {},
  };
  writeFileSync(join(cwd, "evolving.config.json"), JSON.stringify(cfg, null, 2));
}

function writePrompts(promptsDir: string): void {
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "scout.md"), "scout default\n");
  writeFileSync(join(promptsDir, "worker.md"), "worker default\n");
  writeFileSync(join(promptsDir, "gatekeeper.md"), "gatekeeper default\n");
  writeFileSync(join(promptsDir, "retrospector.md"), "retrospector default\n");
}

function writeLog(logPath: string, entries: CycleEntry[]): void {
  mkdirSync(join(logPath, ".."), { recursive: true });
  writeFileSync(logPath, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

function fakeRuntime(
  output: RetrospectorOutput | string,
  status: AgentResult["status"] = "ok",
): AgentRuntime {
  return {
    async run(_opts: AgentRunOptions): Promise<AgentResult> {
      return {
        output: typeof output === "string" ? output : JSON.stringify(output),
        tokensUsed: 1234,
        durationMs: 50,
        status,
      };
    },
  };
}

const validOutput: RetrospectorOutput = {
  windowSize: 10,
  patterns: [{ description: "discard cluster", cycles: [2, 3] }],
  suggestions: [
    {
      promptFile: "scout",
      diff: "@@ -1 +1 @@\n-old\n+new\n",
      rationale: "anchor on pattern 1.",
    },
  ],
};

describe("retrospectCommand", () => {
  test("happy path — writes a markdown artifact and prints its path", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(cwd, "evolving.log.jsonl"), [
        keepEntry(1),
        discardEntry(2, "x"),
        discardEntry(3, "y"),
      ]);

      const { io, lines } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");

      // Artifact file written.
      const dir = join(cwd, ".evolving", "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
      const body = readFileSync(join(dir, files[0] ?? ""), "utf8");
      expect(body).toContain("# Retrospective");
      expect(body).toContain("### scout.md");
      expect(body).toContain("anchor on pattern 1");
      // Cycle range derived from the actual log entries (1–3).
      expect(body).toContain("Cycle range: 1–3");
      // Counts derived from the actual log (1 keep, 2 discards).
      expect(body).toContain("keeps 1 · discards 2");

      // Path printed to stdout.
      const printed = lines.join("\n");
      expect(printed).toContain(files[0] ?? "");
    });
  });

  test("schema-fail — prints error, no artifact written, returns kind=agent-error", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(cwd, "evolving.log.jsonl"), [keepEntry(1)]);

      const { io, lines } = captureIO();
      const r = await retrospectCommand({ cwd, runtimeFactory: () => fakeRuntime("not json") }, io);
      expect(r.kind).toBe("agent-error");

      // No artifact file written.
      const dir = join(cwd, ".evolving", "retrospectives");
      const files = (() => {
        try {
          return readdirSync(dir);
        } catch {
          return [];
        }
      })();
      expect(files.length).toBe(0);

      const printed = lines.join("\n");
      expect(printed).toMatch(/retrospect.*failed/i);
      expect(printed).toMatch(/no artifact written/i);
    });
  });

  test("surfaces a count when malformed log lines are skipped", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      writePrompts(join(cwd, ".evolving", "prompts"));
      const logPath = join(cwd, "evolving.log.jsonl");
      // One good line + two malformed lines.
      const good = JSON.stringify(keepEntry(1));
      writeFileSync(logPath, `${good}\n{ not json\nalso not json\n`);

      const { io, lines } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toMatch(/skipped 2 malformed/);
    });
  });

  test("runtime-fail — surfaces timeout/error and writes no artifact", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(cwd, "evolving.log.jsonl"), [keepEntry(1)]);

      const { io, lines } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime("", "timeout") },
        io,
      );
      expect(r.kind).toBe("agent-error");

      const printed = lines.join("\n");
      expect(printed).toMatch(/timeout/i);
    });
  });

  test("config-error — missing config aborts with config-error", async () => {
    await withTempDir(async (cwd) => {
      const { io } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("config-error");
    });
  });

  test("named tag — reads .evolving/<tag>/ prompts and log, writes there", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      const tagBase = join(cwd, ".evolving", "experiment");
      writePrompts(join(tagBase, "prompts"));
      writeLog(join(tagBase, "evolving.log.jsonl"), [keepEntry(1)]);

      const { io } = captureIO();
      const r = await retrospectCommand(
        { cwd, tag: "experiment", runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");

      const dir = join(tagBase, "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
    });
  });

  test("--run <runId> — reads run-dir log and writes artifact with runId in filename", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      const runId = "abc12345";
      const runDir = join(cwd, ".evolving", "runs", runId);
      mkdirSync(runDir, { recursive: true });
      // Run-path layout: prompts live at .evolving/prompts/, log under run-dir.
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(runDir, "log.jsonl"), [keepEntry(1), discardEntry(2, "x")]);

      const { io, lines } = captureIO();
      const r = await retrospectCommand(
        { cwd, run: runId, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");

      const dir = join(cwd, ".evolving", "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
      // Filename includes the runId so per-run artifacts don't collide.
      expect(files[0]).toContain(runId);
      expect(files[0]).toMatch(/-abc12345\.md$/);

      const body = readFileSync(join(dir, files[0] ?? ""), "utf8");
      // Cycle range derived from the run-dir log (1–2), proving we read the
      // right log file (not the legacy `evolving.log.jsonl` at the root).
      expect(body).toContain("Cycle range: 1–2");

      const printed = lines.join("\n");
      expect(printed).toContain(files[0] ?? "");
    });
  });

  test("--label <name> — selects the labeled run", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      const runId = "deadbeef";
      const runDir = join(cwd, ".evolving", "runs", runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "label"), "perf\n");
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(runDir, "log.jsonl"), [keepEntry(1)]);

      const { io } = captureIO();
      const r = await retrospectCommand(
        { cwd, label: "perf", runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");

      const dir = join(cwd, ".evolving", "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
      expect(files[0]).toContain(runId);
    });
  });

  test("auto-resolves when exactly one run exists and no selector is passed", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      const runId = "11112222";
      const runDir = join(cwd, ".evolving", "runs", runId);
      mkdirSync(runDir, { recursive: true });
      writePrompts(join(cwd, ".evolving", "prompts"));
      writeLog(join(runDir, "log.jsonl"), [keepEntry(1)]);

      const { io } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("ok");

      const dir = join(cwd, ".evolving", "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
      expect(files[0]).toContain(runId);
    });
  });

  test("returns run-not-found for an unknown runId", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      // Create one real run-dir so listRuns isn't empty (otherwise the
      // not-found path falls back to legacy main).
      mkdirSync(join(cwd, ".evolving", "runs", "aaaa1111"), { recursive: true });
      writePrompts(join(cwd, ".evolving", "prompts"));

      const { io } = captureIO();
      const r = await retrospectCommand(
        { cwd, run: "deadbeef", runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") {
        expect(r.reason).toContain("deadbeef");
      }
    });
  });

  test("returns run-ambiguous when multiple runs exist and no selector is passed", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      mkdirSync(join(cwd, ".evolving", "runs", "aaaa1111"), { recursive: true });
      mkdirSync(join(cwd, ".evolving", "runs", "bbbb2222"), { recursive: true });
      writePrompts(join(cwd, ".evolving", "prompts"));

      const { io, lines } = captureIO();
      const r = await retrospectCommand(
        { cwd, runtimeFactory: () => fakeRuntime(validOutput) },
        io,
      );
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        expect(r.runs).toHaveLength(2);
        const ids = r.runs.map((x) => x.runId).sort();
        expect(ids).toEqual(["aaaa1111", "bbbb2222"]);
      }
      // The user sees both options surfaced in the print stream.
      const printed = lines.join("\n");
      expect(printed).toContain("aaaa1111");
      expect(printed).toContain("bbbb2222");
    });
  });

  test("empty log — still runs (agent gets an empty window) and writes the artifact", async () => {
    await withTempDir(async (cwd) => {
      writeBaseConfig(cwd);
      writePrompts(join(cwd, ".evolving", "prompts"));
      // No log file at all — first-run case.

      const { io } = captureIO();
      const r = await retrospectCommand(
        {
          cwd,
          runtimeFactory: () => fakeRuntime({ windowSize: 0, patterns: [], suggestions: [] }),
        },
        io,
      );
      expect(r.kind).toBe("ok");

      const dir = join(cwd, ".evolving", "retrospectives");
      const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
      expect(files.length).toBe(1);
      const body = readFileSync(join(dir, files[0] ?? ""), "utf8");
      // No cycle-range line when log is empty.
      expect(body).not.toContain("Cycle range:");
      expect(body).toMatch(/no patterns/i);
    });
  });
});
