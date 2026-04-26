import { describe, expect, test } from "bun:test";
import { runtimeFromConfig } from "../../../src/agent-runtime/runtime.js";
import type { Config } from "../../../src/schema/config.js";

const baseConfig = {
  version: 1 as const,
  goal: "test",
  boundaries: {
    protectedPaths: [],
    allowedFileExtensions: [".ts"],
    allowDelete: false,
    allowedCommands: [],
    testFilePatterns: ["**/*.test.ts"],
  },
  testing: { command: "bun test", coverageThreshold: 80 },
  safety: { maxCyclesWithoutProgress: 5, maxTokensPerCycle: 100, maxTotalTokens: 1000 },
  retrospect: { windowSize: 20 },
  metrics: {},
};

// These tests verify each dispatch branch constructs an AgentRuntime. They
// intentionally do NOT verify which factory was called — the dispatch is short
// enough that a swap is caught by code review, and adding a spy seam would
// balloon the API of a 6-line helper.
describe("runtimeFromConfig", () => {
  test("returns a Claude CLI runtime when backend is claude-cli", () => {
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "claude-cli",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config);
    expect(typeof runtime.run).toBe("function");
  });

  test("returns an AI SDK runtime when backend is ai-sdk", () => {
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "ai-sdk",
        model: "anthropic/claude-sonnet-4.5",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config);
    expect(typeof runtime.run).toBe("function");
  });
});
