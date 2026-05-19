import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveViolations,
  snapshotViolationBaseline,
} from "../../../src/orchestrator/run-cycle.js";
import type { SandboxManager } from "../../../src/sandbox/manager.js";

/**
 * Build a `SandboxManager` whose `violations()` store exposes the duck-typed
 * `getCount()` / `getViolations()` shape `runCycle` looks for. Each call to
 * `violations()` returns the same store snapshot — production ASRT behaves
 * the same way (the store is a singleton).
 */
function fakeSandbox(events: Array<{ line: string; command?: string; timestamp: Date }>): {
  sandbox: SandboxManager;
  store: {
    getCount: () => number;
    getViolations: () => typeof events;
  };
} {
  const store = {
    getCount: () => events.length,
    getViolations: () => events,
  };
  const sandbox = {
    spawn: async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      // biome-ignore lint/suspicious/noExplicitAny: test fake — store type is irrelevant here
      violations: store as any,
      timedOut: false,
      aborted: false,
    }),
    // biome-ignore lint/suspicious/noExplicitAny: test fake — duck-type store
    violations: () => store as any,
  } as unknown as SandboxManager;
  return { sandbox, store };
}

describe("snapshotViolationBaseline", () => {
  test("reads the count from a duck-typed store", () => {
    const { sandbox } = fakeSandbox([
      { line: "deny one", timestamp: new Date() },
      { line: "deny two", timestamp: new Date() },
    ]);
    expect(snapshotViolationBaseline(sandbox)).toBe(2);
  });

  test("returns 0 when the store does not expose getCount (test fake)", () => {
    const sandbox = { violations: () => ({}) } as unknown as SandboxManager;
    expect(snapshotViolationBaseline(sandbox)).toBe(0);
  });

  test("returns 0 when violations() throws", () => {
    const sandbox = {
      violations: () => {
        throw new Error("uninit");
      },
    } as unknown as SandboxManager;
    expect(snapshotViolationBaseline(sandbox)).toBe(0);
  });
});

describe("resolveViolations", () => {
  test("undefined when the store lacks the expected methods", () => {
    const sandbox = { violations: () => ({}) } as unknown as SandboxManager;
    expect(resolveViolations(sandbox, 0, 1, undefined)).toBeUndefined();
  });

  test("undefined when violations() throws", () => {
    const sandbox = {
      violations: () => {
        throw new Error("uninit");
      },
    } as unknown as SandboxManager;
    expect(resolveViolations(sandbox, 0, 1, undefined)).toBeUndefined();
  });

  test("undefined when the delta is zero", () => {
    const { sandbox } = fakeSandbox([{ line: "deny", timestamp: new Date() }]);
    // baseline already equals the post-cycle count → no new events.
    expect(resolveViolations(sandbox, 1, 1, undefined)).toBeUndefined();
  });

  test("parses paths from ASRT lines and ranks top 5 by count", () => {
    const ts = new Date("2026-05-01T10:00:00Z");
    const { sandbox } = fakeSandbox([
      { line: "zsh(123) deny(1) file-read-data /etc/passwd", timestamp: ts },
      { line: "zsh(123) deny(1) file-read-data /etc/passwd", timestamp: ts },
      { line: "zsh(123) deny(1) file-read-data /etc/passwd", timestamp: ts },
      { line: "zsh(123) deny(1) file-write-data /a", timestamp: ts },
      { line: "zsh(123) deny(1) file-write-data /b", timestamp: ts },
      { line: "zsh(123) deny(1) process-exec /c", timestamp: ts },
      { line: 'zsh(123) deny(1) network-outbound (remote tcp "host:443")', timestamp: ts },
      { line: "opaque deny line with no extractable path", timestamp: ts },
    ]);
    const result = resolveViolations(sandbox, 0, 7, undefined);
    expect(result).toBeDefined();
    expect(result?.total).toBe(8);
    expect(result?.topDeniedPaths).toHaveLength(5);
    // Highest-count entry is the parsed `/etc/passwd` path.
    expect(result?.topDeniedPaths[0]).toEqual({
      path: "/etc/passwd",
      count: 3,
      syscallCategory: "read",
    });
  });

  test("writes events as JSONL to <violationsDir>/<cycle>.jsonl when supplied", () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-vio-"));
    try {
      const ts = new Date("2026-05-01T12:34:56.000Z");
      const { sandbox } = fakeSandbox([
        { line: "deny write /etc/passwd", command: "echo > /etc/passwd", timestamp: ts },
        { line: "deny network", timestamp: ts },
      ]);
      const result = resolveViolations(sandbox, 0, 7, dir);
      expect(result?.total).toBe(2);

      const file = join(dir, "7.jsonl");
      expect(existsSync(file)).toBe(true);
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const first = JSON.parse(lines[0] as string);
      expect(first.timestamp).toBe("2026-05-01T12:34:56.000Z");
      expect(first.line).toBe("deny write /etc/passwd");
      expect(first.command).toBe("echo > /etc/passwd");
      const second = JSON.parse(lines[1] as string);
      expect(second.command).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("string timestamps are passed through unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-vio-"));
    try {
      const sandbox = {
        violations: () => ({
          getCount: () => 1,
          // biome-ignore lint/suspicious/noExplicitAny: test fake mismatches the typed shape on purpose
          getViolations: () => [{ line: "deny", timestamp: "raw-string" as any }] as any,
        }),
      } as unknown as SandboxManager;
      const result = resolveViolations(sandbox, 0, 9, dir);
      expect(result?.total).toBe(1);
      const lines = readFileSync(join(dir, "9.jsonl"), "utf8").trim().split("\n");
      const parsed = JSON.parse(lines[0] as string);
      expect(parsed.timestamp).toBe("raw-string");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file-write failure is swallowed; summary still flows through", () => {
    const ts = new Date();
    const { sandbox } = fakeSandbox([{ line: "deny", timestamp: ts }]);
    // Pass a path under a non-existent unwriteable parent — `mkdirSync`
    // will fail with EACCES on Linux/macOS for `/proc/...`.
    const result = resolveViolations(sandbox, 0, 1, "/proc/forbidden");
    expect(result?.total).toBe(1);
  });
});
