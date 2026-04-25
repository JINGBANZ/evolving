import { describe, expect, test } from "bun:test";
import {
  aggregateAllowedCommands,
  buildToolset,
  defaultRetrospectorGlobs,
} from "../../src/agent/toolset.js";
import type { Config } from "../../src/schema/config.js";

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
    const tools = buildToolset("worker", baseConfig, paths);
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
    const tools = buildToolset("worker", cfg, paths);
    expect(names(tools)).toEqual([
      "deleteFile",
      "listFiles",
      "readFile",
      "runCommand",
      "searchFiles",
      "writeFile",
    ]);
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
});

describe("aggregateAllowedCommands", () => {
  test("merges allowedCommands + testing.command + metrics commands", () => {
    expect(aggregateAllowedCommands(baseConfig).sort()).toEqual([
      "node scripts/lh.mjs",
      "npm run build",
      "npm run lint",
      "npm test",
      "tokei --output json",
    ]);
  });

  test("dedupes when the test command is already in allowedCommands", () => {
    const cfg: Config = {
      ...baseConfig,
      boundaries: { ...baseConfig.boundaries, allowedCommands: ["npm test", "npm run lint"] },
      metrics: {},
    };
    const merged = aggregateAllowedCommands(cfg);
    expect(merged.filter((c) => c === "npm test").length).toBe(1);
  });

  test("works when metrics is empty", () => {
    const cfg: Config = { ...baseConfig, metrics: {} };
    expect(aggregateAllowedCommands(cfg).sort()).toEqual([
      "npm run build",
      "npm run lint",
      "npm test",
    ]);
  });
});

describe("defaultRetrospectorGlobs", () => {
  test("covers default-tag and tagged prompt locations", () => {
    expect(defaultRetrospectorGlobs()).toContain(".evolving/prompts/*.md");
    expect(defaultRetrospectorGlobs()).toContain(".evolving/*/prompts/*.md");
  });
});
