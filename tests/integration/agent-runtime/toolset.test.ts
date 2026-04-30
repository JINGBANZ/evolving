import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildToolset,
  defaultRetrospectorGlobs,
  metricAllowedCommands,
  workerAllowedCommands,
} from "../../../src/agent-runtime/toolset.js";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";
import type { Config } from "../../../src/schema/config.js";

const baseConfig: Config = {
  version: 1,
  goal: "test goal",
  boundaries: {
    protectedPaths: ["src/auth/"],
    allowedFileExtensions: [".ts"],
    allowDelete: false,
    allowedCommands: ["npm run lint", "npm run build"],
    testFilePatterns: ["**/*.test.ts"],
  },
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

  test("worker gets read tools + runCommand + writeFile (no deleteFile by default)", () => {
    const tools = buildToolset("worker", baseConfig, paths, noopSandbox());
    expect(names(tools)).toEqual([
      "listFiles",
      "readFile",
      "runCommand",
      "searchFiles",
      "writeFile",
    ]);
  });

  test("worker gains deleteFile when allowDelete is true", () => {
    const cfg = { ...baseConfig, boundaries: { ...baseConfig.boundaries, allowDelete: true } };
    const tools = buildToolset("worker", cfg, paths, noopSandbox());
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

describe("workerAllowedCommands", () => {
  test("merges boundaries.allowedCommands + testing.command", () => {
    expect(workerAllowedCommands(baseConfig).sort()).toEqual([
      "npm run build",
      "npm run lint",
      "npm test",
    ]);
  });

  test("excludes metric commands deliberately", () => {
    expect(workerAllowedCommands(baseConfig)).not.toContain("tokei --output json");
    expect(workerAllowedCommands(baseConfig)).not.toContain("node scripts/lh.mjs");
  });

  test("dedupes when the test command is already in allowedCommands", () => {
    const cfg: Config = {
      ...baseConfig,
      boundaries: { ...baseConfig.boundaries, allowedCommands: ["npm test", "npm run lint"] },
    };
    expect(workerAllowedCommands(cfg).filter((c) => c === "npm test").length).toBe(1);
  });
});

describe("metricAllowedCommands", () => {
  test("returns just the metric commands", () => {
    expect(metricAllowedCommands(baseConfig).sort()).toEqual([
      "node scripts/lh.mjs",
      "tokei --output json",
    ]);
  });

  test("returns empty when metrics is empty", () => {
    const cfg: Config = { ...baseConfig, metrics: {} };
    expect(metricAllowedCommands(cfg)).toEqual([]);
  });
});

describe("defaultRetrospectorGlobs", () => {
  test("with no tag: union of default + namespaced layouts (caller doesn't yet know the tag)", () => {
    const globs = defaultRetrospectorGlobs();
    expect(globs).toContain(".evolving/prompts/*.md");
    expect(globs).toContain(".evolving/*/prompts/*.md");
  });

  test("tag === 'main': narrows to the flat default-tag prompts dir only", () => {
    expect(defaultRetrospectorGlobs("main")).toEqual([".evolving/prompts/*.md"]);
  });

  test("non-default tag: narrows to that tag's namespaced prompts dir only", () => {
    expect(defaultRetrospectorGlobs("experiment")).toEqual([".evolving/experiment/prompts/*.md"]);
    // Cross-tag isolation: an `experiment`-scoped Retrospector cannot match
    // the default-tag layout or another tag's directory.
    expect(defaultRetrospectorGlobs("experiment")).not.toContain(".evolving/prompts/*.md");
    expect(defaultRetrospectorGlobs("experiment")).not.toContain(".evolving/*/prompts/*.md");
  });
});
