import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  renderViolations,
  sandboxViolationsCommand,
  type ViolationRecord,
} from "../../../src/cli/sandbox-violations.js";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";
import { sanitizedGitEnv, withTempGitRepo } from "../../helpers/temp-git-repo.js";

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const originalConsoleError = console.error;
let stderr: string[] = [];

beforeEach(() => {
  stderr = [];
  console.error = (msg?: unknown) => {
    stderr.push(String(msg));
  };
});

afterEach(() => {
  console.error = originalConsoleError;
});

async function setupBase(repo: string): Promise<void> {
  writeFileSync(join(repo, "a.txt"), "x");
  const env = sanitizedGitEnv();
  spawnSync("git", ["add", "."], { cwd: repo, env });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, env });
}

function makeRun(repo: string, runId: string): { runDir: string; violationsDir: string } {
  const paths = resolveRunPaths(repo, runId);
  mkdirSync(paths.runDir, { recursive: true });
  return { runDir: paths.runDir, violationsDir: paths.violationsDir };
}

function writeJsonl(path: string, records: object[]): void {
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

describe("sandboxViolationsCommand", () => {
  test("missing violations dir prints 'no violations recorded' and returns ok", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "aaaa1111";
      makeRun(repo, runId);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("no violations recorded");
    });
  });

  test("empty violations dir is ok", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "bbbb2222";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("no violations recorded");
    });
  });

  test("renders rows from a single cycle file", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "cccc3333";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "3.jsonl"), [
        {
          timestamp: "2026-05-01T12:00:00.000Z",
          line: "deny file-write /etc/passwd",
          command: "bash -c 'echo > /etc/passwd'",
        },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("Cycle");
      expect(out).toContain("Timestamp");
      expect(out).toContain("Command");
      expect(out).toContain("Deny line");
      expect(out).toContain("3");
      expect(out).toContain("deny file-write");
    });
  });

  test("--cycle filters to a single cycle", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "dddd4444";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny one" },
      ]);
      writeJsonl(join(violationsDir, "2.jsonl"), [
        { timestamp: "2026-05-01T11:00:00.000Z", line: "deny two" },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId, cycle: 2 }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("deny two");
      expect(out).not.toContain("deny one");
    });
  });

  test("--cycle with no matching file yields 'no violations recorded'", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "eeee5555";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny one" },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId, cycle: 99 }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("no violations recorded");
    });
  });

  test("--since filters cycles below the cutoff", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "ffff6666";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny one" },
      ]);
      writeJsonl(join(violationsDir, "2.jsonl"), [
        { timestamp: "2026-05-01T11:00:00.000Z", line: "deny two" },
      ]);
      writeJsonl(join(violationsDir, "3.jsonl"), [
        { timestamp: "2026-05-01T12:00:00.000Z", line: "deny three" },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId, since: 2 }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).not.toContain("deny one");
      expect(out).toContain("deny two");
      expect(out).toContain("deny three");
    });
  });

  test("--cycle and --since are AND-ed", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "11112222";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny one" },
      ]);
      writeJsonl(join(violationsDir, "2.jsonl"), [
        { timestamp: "2026-05-01T11:00:00.000Z", line: "deny two" },
      ]);

      const { io, lines } = captureIO();
      // since=2 keeps {2}; cycle=1 keeps {1}; AND => {} → empty.
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId, cycle: 1, since: 2 }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("no violations recorded");
    });
  });

  test("ignores non-numeric filenames", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "33334444";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny good" },
      ]);
      writeFileSync(join(violationsDir, "garbage.txt"), "not jsonl");
      writeFileSync(join(violationsDir, "abc.jsonl"), "{}\n");

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("deny good");
    });
  });

  test("warns about and skips malformed lines", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "55556666";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeFileSync(
        join(violationsDir, "1.jsonl"),
        `${JSON.stringify({ timestamp: "2026-05-01T10:00:00.000Z", line: "ok line" })}\n` +
          `not json\n` +
          `\n`,
      );

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      expect(out).toContain("skipped 1 malformed");
      expect(out).toContain("ok line");
    });
  });

  test("sorts by cycle ascending then timestamp ascending", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "77778888";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "2.jsonl"), [
        { timestamp: "2026-05-01T11:00:00.000Z", line: "B-late" },
        { timestamp: "2026-05-01T10:00:00.000Z", line: "B-early" },
      ]);
      writeJsonl(join(violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T09:00:00.000Z", line: "A-only" },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      const out = lines.join("\n");
      const aIdx = out.indexOf("A-only");
      const bEarlyIdx = out.indexOf("B-early");
      const bLateIdx = out.indexOf("B-late");
      expect(aIdx).toBeGreaterThan(-1);
      expect(bEarlyIdx).toBeGreaterThan(aIdx);
      expect(bLateIdx).toBeGreaterThan(bEarlyIdx);
    });
  });

  test("resolves run by --label", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "99990000";
      const paths = resolveRunPaths(repo, runId);
      mkdirSync(paths.runDir, { recursive: true });
      mkdirSync(paths.violationsDir, { recursive: true });
      writeFileSync(paths.labelFile, "perf\n");
      writeJsonl(join(paths.violationsDir, "1.jsonl"), [
        { timestamp: "2026-05-01T10:00:00.000Z", line: "deny labeled" },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, label: "perf" }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("deny labeled");
    });
  });

  test("returns run-not-found when --run does not match", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const { io } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: "deadbeef" }, io);
      expect(r.kind).toBe("run-not-found");
      if (r.kind === "run-not-found") expect(r.reason).toContain("deadbeef");
    });
  });

  test("returns run-ambiguous when multiple runs exist and no selector", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      makeRun(repo, "11110001");
      makeRun(repo, "22220002");

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo }, io);
      expect(r.kind).toBe("run-ambiguous");
      if (r.kind === "run-ambiguous") {
        expect(r.runs.length).toBe(2);
        expect(r.reason).toContain("multiple runs");
      }
      expect(lines.join("\n")).toContain("multiple runs");
    });
  });

  test("surfaces optional fields when present", async () => {
    await withTempGitRepo(setupBase, async (repo) => {
      const runId = "abcdef01";
      const { violationsDir } = makeRun(repo, runId);
      mkdirSync(violationsDir, { recursive: true });
      writeJsonl(join(violationsDir, "1.jsonl"), [
        {
          timestamp: "2026-05-01T10:00:00.000Z",
          line: "deny with extras",
          command: "make build",
          pid: 12345,
          syscall: "open",
          path: "/etc/passwd",
        },
      ]);

      const { io, lines } = captureIO();
      const r = await sandboxViolationsCommand({ cwd: repo, run: runId }, io);
      expect(r.kind).toBe("ok");
      expect(lines.join("\n")).toContain("make build");
    });
  });
});

describe("renderViolations", () => {
  test("returns 'no violations recorded' for empty input", () => {
    expect(renderViolations([])).toContain("no violations recorded");
  });

  test("renders header + separator + row", () => {
    const records: ViolationRecord[] = [
      {
        cycle: 1,
        timestamp: "2026-05-01T12:34:56.000Z",
        line: "deny file-write /tmp/x",
        command: "echo hi",
      },
    ];
    const out = renderViolations(records);
    expect(out).toContain("Cycle");
    expect(out).toContain("---");
    expect(out).toContain("echo hi");
    expect(out).toContain("deny file-write");
  });

  test("truncates a long deny line with ellipsis", () => {
    const longLine = `deny ${"x".repeat(200)}`;
    const records: ViolationRecord[] = [
      { cycle: 1, timestamp: "2026-05-01T12:00:00.000Z", line: longLine },
    ];
    const out = renderViolations(records);
    expect(out).toContain("...");
    expect(out).not.toContain("x".repeat(200));
  });

  test("truncates a long command", () => {
    const longCmd = "cmd ".repeat(20);
    const records: ViolationRecord[] = [
      {
        cycle: 1,
        timestamp: "2026-05-01T12:00:00.000Z",
        line: "deny",
        command: longCmd,
      },
    ];
    const out = renderViolations(records);
    expect(out).toContain("...");
  });

  test("passes through unparseable timestamps", () => {
    const records: ViolationRecord[] = [{ cycle: 1, timestamp: "not-a-date", line: "deny" }];
    const out = renderViolations(records);
    expect(out).toContain("not-a-date");
  });

  test("formats parseable ISO timestamps as HH:MM:SS", () => {
    const records: ViolationRecord[] = [
      { cycle: 1, timestamp: "2026-05-01T12:34:56.000Z", line: "deny" },
    ];
    const out = renderViolations(records);
    // The exact local rendering depends on the environment; we use UTC formatting,
    // so 12:34:56 should appear verbatim.
    expect(out).toContain("12:34:56");
  });

  test("renders empty command as a dash", () => {
    const records: ViolationRecord[] = [
      { cycle: 1, timestamp: "2026-05-01T12:00:00.000Z", line: "deny" },
    ];
    const out = renderViolations(records);
    expect(out).toContain("—");
  });
});
