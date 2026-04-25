import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../../../src/persistence/config-loader.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-cfg-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

const minimalConfig = {
  version: 1,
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
    backend: "claude-cli",
    timeoutMinutes: 15,
    timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
  },
  safety: { maxCyclesWithoutProgress: 5, maxTokensPerCycle: 100000, maxTotalTokens: 1000000 },
  retrospect: { windowSize: 20 },
  metrics: {},
};

describe("loadConfig", () => {
  test("loads and returns a typed Config when file is valid", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "evolving.config.json");
      writeFileSync(path, JSON.stringify(minimalConfig));
      const cfg = await loadConfig(path);
      expect(cfg.goal).toBe("Improve UX");
      expect(cfg.runtime.backend).toBe("claude-cli");
    });
  });

  test("throws ConfigError with init hint when file is missing", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "missing.json");
      let caught: ConfigError | null = null;
      try {
        await loadConfig(path);
      } catch (err) {
        caught = err as ConfigError;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught?.message).toContain("not found");
      expect(caught?.message).toContain("evolving init");
      expect(caught?.path).toBe(path);
    });
  });

  test("throws ConfigError when JSON is malformed", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "bad.json");
      writeFileSync(path, "{ this is not json }");
      expect(loadConfig(path)).rejects.toThrow(/not valid JSON/);
    });
  });

  test("throws ConfigError when schema validation fails, with field paths", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "invalid.json");
      const bad = { ...minimalConfig, runtime: { ...minimalConfig.runtime, backend: "openai" } };
      writeFileSync(path, JSON.stringify(bad));
      let caught: ConfigError | null = null;
      try {
        await loadConfig(path);
      } catch (err) {
        caught = err as ConfigError;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught?.message).toContain("fails validation");
      expect(caught?.message).toContain("runtime.backend");
    });
  });

  test("rejects when required field is missing", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "incomplete.json");
      writeFileSync(path, JSON.stringify({ version: 1 }));
      expect(loadConfig(path)).rejects.toThrow(/fails validation/);
    });
  });
});
