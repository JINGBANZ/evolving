import { describe, expect, test } from "bun:test";
import { config, configJsonSchema } from "../../../src/schema/config.js";

const valid = {
  version: 1 as const,
  goal: "Improve UX",
  boundaries: {
    protectedPaths: ["src/auth/"],
    allowedFileExtensions: [".ts"],
    allowDelete: false,
    allowedCommands: ["npm test"],
    testFilePatterns: ["**/*.test.ts"],
  },
  testing: { command: "npm test", coverageThreshold: 80 },
  runtime: {
    backend: "claude-cli" as const,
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
    lint: { command: "npm run lint:count --silent", direction: "lower" as const },
    lighthouse: {
      command: "node scripts/lh.mjs",
      direction: "higher" as const,
      sampleEveryNCycles: 10,
    },
    loc: { command: "tokei --output json" },
  },
};

describe("config schema", () => {
  test("parses the canonical spec example", () => {
    expect(config.parse(valid)).toEqual(valid);
  });

  test("rejects unknown runtime.backend", () => {
    const bad = structuredClone(valid);
    bad.runtime.backend = "gpt-cli" as unknown as "claude-cli";
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("rejects negative timeoutMinutes", () => {
    const bad = structuredClone(valid);
    bad.runtime.timeoutMinutes = -1;
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("accepts the ai-sdk backend with a model field", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "ai-sdk" as const,
      model: "anthropic/claude-sonnet-4.5",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    };
    expect(config.safeParse(ok).success).toBe(true);
  });

  test("ai-sdk backend rejects an empty model string", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.runtime = {
      backend: "ai-sdk" as const,
      model: "",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    };
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("ai-sdk backend requires a model field", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.runtime = {
      backend: "ai-sdk" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    };
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("ai-sdk backend accepts maxSteps as a positive integer", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "ai-sdk" as const,
      model: "openai/gpt-5",
      maxSteps: 75,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    };
    expect(config.safeParse(ok).success).toBe(true);
  });

  test("ai-sdk backend rejects non-integer maxSteps", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.runtime = {
      backend: "ai-sdk" as const,
      model: "openai/gpt-5",
      maxSteps: 3.5,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    };
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("metrics entry direction is optional", () => {
    const bad = structuredClone(valid);
    delete (bad.metrics.loc as { direction?: string }).direction;
    expect(config.safeParse(bad).success).toBe(true);
  });

  test("metrics entry rejects unknown direction", () => {
    const bad = structuredClone(valid) as typeof valid & {
      metrics: { loc: { command: string; direction: string } };
    };
    bad.metrics.loc = { command: "x", direction: "sideways" };
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("exports a JSON Schema snapshot", () => {
    expect(configJsonSchema).toMatchSnapshot();
  });
});
