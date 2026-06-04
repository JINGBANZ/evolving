import { describe, expect, test } from "bun:test";
import {
  config,
  configJsonSchema,
  getTestFilePatterns,
  LEGACY_TEST_FILE_PATTERNS,
} from "../../../src/schema/config.js";

const valid = {
  version: 1 as const,
  goal: "Improve UX",
  testing: { command: "npm test" },
  runtime: {
    backend: "claude-code" as const,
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
    bad.runtime.backend = "gpt-cli" as unknown as "claude-code";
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

  test("rev 5: setup field is optional and accepted", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.setup = {
      command: "bun install",
      markerFile: "bun.lockb",
      installedSentinel: "node_modules",
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.setup).toEqual({
        command: "bun install",
        markerFile: "bun.lockb",
        installedSentinel: "node_modules",
      });
    }
  });

  test("rev 5: setup is omitted from parsed output when absent in input", () => {
    // Strangler invariant: legacy config files have no `setup` field, and the
    // parsed output reflects that. Behavioural defaults are applied later by
    // consumer-time helpers, not the schema (so existing `Config` literal
    // builders keep compiling without touching them).
    const result = config.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.setup).toBeUndefined();
    }
  });

  test("rev 5: setup individual fields default to '' inside the object", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.setup = {};
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.setup).toEqual({
        command: "",
        markerFile: "",
        installedSentinel: "",
      });
    }
  });

  test("rev 5: runtime.network is optional and absent when omitted", () => {
    const result = config.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.runtime.network).toBeUndefined();
  });

  test("rev 5: runtime.network accepts 'allow'", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "claude-code" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      network: "allow",
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.runtime.network).toBe("allow");
  });

  test("rev 5: runtime.network accepts 'deny'", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "claude-code" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      network: "deny",
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.runtime.network).toBe("deny");
  });

  test("rev 5: runtime.network rejects unknown values", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.runtime = {
      backend: "claude-code" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      network: "maybe",
    };
    expect(config.safeParse(bad).success).toBe(false);
  });

  test("rev 5: runtime.env is optional and absent when omitted", () => {
    const result = config.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.runtime.env).toBeUndefined();
  });

  test("rev 5: runtime.env.passthrough defaults to [] when env is supplied empty", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "ai-sdk" as const,
      model: "openai/gpt-5",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      env: {},
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.runtime.env).toEqual({ passthrough: [] });
    }
  });

  test("rev 5: runtime.env.passthrough accepts a list", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "ai-sdk" as const,
      model: "openai/gpt-5",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      env: { passthrough: ["FOO", "BAR"] },
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.runtime.env?.passthrough).toEqual(["FOO", "BAR"]);
    }
  });

  test("rev 5: diff is optional and absent when omitted", () => {
    const result = config.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.diff).toBeUndefined();
  });

  test("rev 5: diff.testFilePatterns defaults to the legacy list when diff is supplied empty", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.diff = {};
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.diff?.testFilePatterns).toEqual([...LEGACY_TEST_FILE_PATTERNS]);
    }
  });

  test("rev 5: diff.testFilePatterns rejects an explicit empty array", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.diff = { testFilePatterns: [] };
    const result = config.safeParse(bad);
    expect(result.success).toBe(false);
  });

  test("rev 5: diff.testFilePatterns can be overridden", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.diff = { testFilePatterns: ["**/*.spec.ts"] };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.diff?.testFilePatterns).toEqual(["**/*.spec.ts"]);
    }
  });

  test("config without a boundaries field parses successfully", () => {
    // Post-migration: the schema no longer has a `boundaries` field. Stale
    // config literals on disk may still carry one — Zod's default object
    // behavior strips unknown keys, so parsing succeeds and the parsed output
    // exposes no `boundaries`.
    const withStaleBoundaries = {
      ...valid,
      boundaries: { protectedPaths: [], testFilePatterns: ["**/*.test.ts"] },
    };
    const result = config.safeParse(withStaleBoundaries);
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).boundaries).toBeUndefined();
    }
  });

  test("getTestFilePatterns: returns diff.testFilePatterns when present", () => {
    const parsed = config.parse({
      ...valid,
      diff: { testFilePatterns: ["**/*.spec.ts"] },
    });
    expect(getTestFilePatterns(parsed)).toEqual(["**/*.spec.ts"]);
  });

  test("getTestFilePatterns: falls back to LEGACY_TEST_FILE_PATTERNS when diff is absent", () => {
    expect(getTestFilePatterns({ diff: undefined })).toEqual([...LEGACY_TEST_FILE_PATTERNS]);
  });

  test("claude-code runtime.allowedDomains is optional and absent when omitted", () => {
    const result = config.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success && result.data.runtime.backend === "claude-code") {
      expect(result.data.runtime.allowedDomains).toBeUndefined();
    }
  });

  test("claude-code runtime.allowedDomains accepts an array of strings", () => {
    const ok = structuredClone(valid) as unknown as Record<string, unknown>;
    ok.runtime = {
      backend: "claude-code" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      allowedDomains: ["api.anthropic.com", "registry.npmjs.org"],
    };
    const result = config.safeParse(ok);
    expect(result.success).toBe(true);
    if (result.success && result.data.runtime.backend === "claude-code") {
      expect(result.data.runtime.allowedDomains).toEqual([
        "api.anthropic.com",
        "registry.npmjs.org",
      ]);
    }
  });

  test("claude-code runtime.allowedDomains rejects non-string entries", () => {
    const bad = structuredClone(valid) as unknown as Record<string, unknown>;
    bad.runtime = {
      backend: "claude-code" as const,
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
      allowedDomains: ["ok", 123],
    };
    expect(config.safeParse(bad).success).toBe(false);
  });
});
