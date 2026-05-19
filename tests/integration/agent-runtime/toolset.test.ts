import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildToolset, defaultRetrospectorGlobs } from "../../../src/agent-runtime/toolset.js";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";
import type { Config } from "../../../src/schema/config.js";

const baseConfig: Config = {
  version: 1,
  goal: "test goal",
  testing: { command: "npm test", coverageThreshold: 80 },
  runtime: {
    backend: "claude-cli",
    timeoutMinutes: 15,
    timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
  },
  safety: {
    maxCyclesWithoutProgress: 5,
    maxTokensPerCycle: 100000,
    maxTotalTokens: 1000000,
  },
  retrospect: { windowSize: 20 },
  metrics: {
    loc: { command: "tokei --output json" },
    lighthouse: { command: "node scripts/lh.mjs", direction: "higher" },
  },
};

const paths = {
  logPath: "/tmp/log.jsonl",
  retrospectorReadGlobs: defaultRetrospectorGlobs(),
};

function names(tools: Array<{ name: string }>): string[] {
  return tools.map((t) => t.name).sort();
}

function noopSandbox(): SandboxManager {
  return {
    async spawn(): Promise<SandboxedSpawnResult> {
      return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
        violations: {} as any,
        timedOut: false,
        aborted: false,
      };
    },
    // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
    violations: () => ({}) as any,
  };
}

describe("buildToolset", () => {
  test("scout gets read-only tools", () => {
    const tools = buildToolset("scout", baseConfig, paths);
    expect(names(tools)).toEqual(["listFiles", "readFile", "searchFiles"]);
  });

  test("gatekeeper gets the same set as scout", () => {
    const scoutTools = buildToolset("scout", baseConfig, paths);
    const gkTools = buildToolset("gatekeeper", baseConfig, paths);
    expect(names(gkTools)).toEqual(names(scoutTools));
  });

  test("worker gets read tools + runCommand + writeFile + deleteFile", () => {
    const tools = buildToolset("worker", baseConfig, paths, noopSandbox());
    expect(names(tools)).toEqual([
      "deleteFile",
      "listFiles",
      "readFile",
      "runCommand",
      "searchFiles",
      "writeFile",
    ]);
  });

  test("worker's runCommand spawns through the sandbox when one is provided", async () => {
    const calls: SandboxedSpawnOpts[] = [];
    const sandbox: SandboxManager = {
      async spawn(opts: SandboxedSpawnOpts): Promise<SandboxedSpawnResult> {
        calls.push(opts);
        return {
          stdout: "hello\n",
          stderr: "",
          exitCode: 0,
          // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
          violations: {} as any,
          timedOut: false,
          aborted: false,
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
      violations: () => ({}) as any,
    };
    const tools = buildToolset("worker", baseConfig, paths, sandbox);
    const runCommand = tools.find((t) => t.name === "runCommand");
    expect(runCommand).toBeDefined();
    if (!runCommand) return;
    const result = await runCommand.execute({ command: "echo hello" }, { cwd: "/tmp/wd" });
    expect(result.isError).toBe(false);
    expect(result.data).toContain("hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("echo hello");
    expect(calls[0]?.cwd).toBe("/tmp/wd");
  });

  test("worker requires a sandbox — building without one throws", () => {
    expect(() => buildToolset("worker", baseConfig, paths)).toThrow(/requires a sandbox/);
  });

  test("worker's runCommand forwards the caller-supplied signal into sandbox.spawn", async () => {
    // M1.4: closes the bash-tool gap. When a caller threads a signal into
    // `buildToolset`, the worker's `runCommand` factory captures it and
    // forwards it into `sandbox.spawn`, so an external abort tears down
    // the bash-tool subprocess instead of waiting on the 5-minute default
    // timeout.
    const calls: SandboxedSpawnOpts[] = [];
    const sandbox: SandboxManager = {
      async spawn(opts: SandboxedSpawnOpts): Promise<SandboxedSpawnResult> {
        calls.push(opts);
        return {
          stdout: "ok",
          stderr: "",
          exitCode: 0,
          // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
          violations: {} as any,
          timedOut: false,
          aborted: false,
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
      violations: () => ({}) as any,
    };
    const ac = new AbortController();
    const tools = buildToolset("worker", baseConfig, paths, sandbox, ac.signal);
    const runCommand = tools.find((t) => t.name === "runCommand");
    expect(runCommand).toBeDefined();
    if (!runCommand) return;
    await runCommand.execute({ command: "echo hi" }, { cwd: "/tmp/wd" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(ac.signal);
  });

  test("retrospector gets readLog and a scoped readFile only", () => {
    const tools = buildToolset("retrospector", baseConfig, paths);
    expect(names(tools)).toEqual(["readFile", "readLog"]);
  });

  test("retrospector's readFile rejects paths outside the prompt globs", async () => {
    const tools = buildToolset("retrospector", baseConfig, paths);
    const readFile = tools.find((t) => t.name === "readFile");
    expect(readFile).toBeDefined();
    if (!readFile) return;
    const result = await readFile.execute({ path: "src/cli.ts" }, { cwd: "/tmp" });
    expect(result.isError).toBe(true);
    expect(result.data).toContain("outside the allowed glob set");
  });

  test("retrospector's readFile rejects in-glob path that symlinks outside cwd", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "evolving-retro-"));
    const outside = mkdtempSync(join(tmpdir(), "evolving-retro-outside-"));
    try {
      mkdirSync(join(cwd, ".evolving/prompts"), { recursive: true });
      writeFileSync(join(outside, "secret.md"), "leaked");
      symlinkSync(join(outside, "secret.md"), join(cwd, ".evolving/prompts/scout.md"));

      const tools = buildToolset("retrospector", baseConfig, paths);
      const readFile = tools.find((t) => t.name === "readFile");
      expect(readFile).toBeDefined();
      if (!readFile) return;
      // The path matches the glob (.evolving/prompts/*.md), so the glob check
      // passes; the cwd-scope layer must catch the symlink escape.
      const result = await readFile.execute({ path: ".evolving/prompts/scout.md" }, { cwd });
      expect(result.isError).toBe(true);
      expect(result.data).toContain("outside the working directory");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("defaultRetrospectorGlobs", () => {
  test("returns the run-independent shared prompts glob", () => {
    expect(defaultRetrospectorGlobs()).toEqual([".evolving/prompts/*.md"]);
  });
});
