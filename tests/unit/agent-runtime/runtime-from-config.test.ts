import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type ClaudeCodeSpawnFn, runtimeFromConfig } from "../../../src/agent-runtime/runtime.js";
import type { Config } from "../../../src/schema/config.js";

const baseConfig = {
  version: 1 as const,
  goal: "test",
  testing: { command: "bun test" },
  safety: { maxCyclesWithoutProgress: 5, maxTokensPerCycle: 100, maxTotalTokens: 1000 },
  retrospect: { windowSize: 20 },
  metrics: {},
};

// These tests verify each dispatch branch constructs an AgentRuntime. They
// intentionally do NOT verify which factory was called — the dispatch is short
// enough that a swap is caught by code review, and adding a spy seam would
// balloon the API of a 6-line helper.
describe("runtimeFromConfig", () => {
  test("returns a Claude Code runtime when backend is claude-code", () => {
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "claude-code",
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

  test("returns a Codex runtime when backend is codex", () => {
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "codex",
        model: "gpt-5-codex",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config);
    expect(typeof runtime.run).toBe("function");
  });

  test("returns a Codex runtime when backend is codex and model is omitted", () => {
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "codex",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config);
    expect(typeof runtime.run).toBe("function");
  });
});

// Minimal fake child shape — enough for the claude-code adapter to drive
// argv assembly + stream parsing to a successful close without a real
// `claude` binary.
function makeFakeChild() {
  const events = new EventEmitter();
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stdin = { write: () => true, end: () => {} };
  return {
    stdout,
    stderr,
    stdin,
    once: (event: string, handler: (arg: unknown) => void) => {
      events.once(event, handler);
    },
    on: (event: string, handler: (arg: unknown) => void) => {
      events.on(event, handler);
    },
    emit: (event: string, arg?: unknown) => events.emit(event, arg),
  };
}

function systemInitLine(cwd = "/tmp/x"): string {
  return `${JSON.stringify({ type: "system", subtype: "init", session_id: "s", cwd })}\n`;
}

function resultLine(text: string): string {
  return `${JSON.stringify({
    type: "result",
    subtype: "success",
    result: text,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  })}\n`;
}

describe("runtimeFromConfig — claude-code allowedDomains threading", () => {
  test("threads runtime.allowedDomains from config into --settings JSON", async () => {
    let capturedArgs: readonly string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
      capturedArgs = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine("/tmp/x"));
        child.stdout.emit("data", resultLine("ok"));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "claude-code",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
        allowedDomains: ["api.anthropic.com", "example.com"],
      },
    };
    const runtime = runtimeFromConfig(config, { claudeCodeSpawn: spawnFn });
    const result = await runtime.run({
      role: "scout",
      systemPrompt: "sp",
      input: "in",
      timeoutMs: 1_000,
      workingDir: "/tmp/x",
    });
    expect(result.status).toBe("ok");

    const settingsIdx = capturedArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const settings = JSON.parse(capturedArgs[settingsIdx + 1] as string) as Record<string, unknown>;
    const sandbox = settings.sandbox as Record<string, unknown>;
    const network = sandbox.network as Record<string, unknown>;
    expect(network.allowedDomains).toEqual(["api.anthropic.com", "example.com"]);
  });

  test("falls back to ['api.anthropic.com'] when config omits allowedDomains", async () => {
    let capturedArgs: readonly string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
      capturedArgs = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine("/tmp/x"));
        child.stdout.emit("data", resultLine("ok"));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const config: Config = {
      ...baseConfig,
      runtime: {
        backend: "claude-code",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
    };
    const runtime = runtimeFromConfig(config, { claudeCodeSpawn: spawnFn });
    await runtime.run({
      role: "scout",
      systemPrompt: "sp",
      input: "in",
      timeoutMs: 1_000,
      workingDir: "/tmp/x",
    });

    const settingsIdx = capturedArgs.indexOf("--settings");
    const settings = JSON.parse(capturedArgs[settingsIdx + 1] as string) as Record<string, unknown>;
    const sandbox = settings.sandbox as Record<string, unknown>;
    const network = sandbox.network as Record<string, unknown>;
    expect(network.allowedDomains).toEqual(["api.anthropic.com"]);
  });
});
