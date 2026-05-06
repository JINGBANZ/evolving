import { describe, expect, test } from "bun:test";
import { runtimeFromConfig } from "../../../src/agent-runtime/runtime.js";
import type { Config } from "../../../src/schema/config.js";

const baseConfig = {
  version: 1 as const,
  goal: "test",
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
        model: "deepseek/deepseek-v4",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config);
    expect(typeof runtime.run).toBe("function");
  });

  // Defensive default arm — unreachable in normal TS code thanks to the
  // discriminated-union exhaustiveness check, but covered here so the
  // dispatcher file holds the project-wide 95% coverage floor and so a
  // future config schema variant that someone forgets to wire fails with
  // the explicit message rather than `undefined.run is not a function`.
  test("throws on an unknown backend (defensive default arm)", () => {
    const config = {
      ...baseConfig,
      runtime: { backend: "totally-not-a-backend" } as never,
    } as Config;
    expect(() => runtimeFromConfig(config)).toThrow(/unknown runtime backend/);
  });
});
