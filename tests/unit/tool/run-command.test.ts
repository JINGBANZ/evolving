/**
 * Unit tests for the sandbox branch of `createRunCommand`.
 *
 * The legacy (validate-command + child_process) path is exercised in
 * `tests/integration/tool/run-command.test.ts` against real processes;
 * here we mock {@link SandboxManager.spawn} so we can pin the contract
 * of the new sandbox-spawn branch (Task 17 — strangler):
 *
 *   - ok exit  → returns merged truncated stdout/stderr, isError=false
 *   - non-zero → `[exit N]` prefix, isError=true
 *   - timeout  → timeout message, isError=true
 *
 * The `runCommand-without-sandbox` (legacy fallback) path is covered by
 * the integration suite. We add one cheap unit-level smoke check that
 * the factory still returns a Tool when no sandbox is supplied — i.e.
 * existing callers continue to work after the strangler.
 */

import { describe, expect, test } from "bun:test";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";
import { createRunCommand } from "../../../src/tool/run-command.js";

interface StubViolations {
  read: never[];
  write: never[];
  network: never[];
}

const emptyViolations: StubViolations = { read: [], write: [], network: [] };

function stubSandbox(
  fn: (opts: SandboxedSpawnOpts) => Promise<SandboxedSpawnResult> | SandboxedSpawnResult,
): { sandbox: SandboxManager; calls: SandboxedSpawnOpts[] } {
  const calls: SandboxedSpawnOpts[] = [];
  const sandbox: SandboxManager = {
    async spawn(opts) {
      calls.push(opts);
      return await fn(opts);
    },
    violations() {
      // biome-ignore lint/suspicious/noExplicitAny: stub for tests
      return emptyViolations as any;
    },
  };
  return { sandbox, calls };
}

describe("createRunCommand (sandbox branch)", () => {
  test("routes through sandbox.spawn with cwd + timeoutMs from factory opts", async () => {
    const { sandbox, calls } = stubSandbox(() => ({
      stdout: "hello\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({
      sandbox,
      cwd: "/tmp/sandbox-run",
      timeoutMs: 1234,
    });
    const r = await tool.execute({ command: "echo hello" }, { cwd: "/ignored-by-sandbox" });
    expect(r.isError).toBe(false);
    expect(r.data).toBe("hello\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      command: "echo hello",
      cwd: "/tmp/sandbox-run",
      timeoutMs: 1234,
    });
  });

  test("falls back to ctx.cwd when factory cwd is omitted", async () => {
    const { sandbox, calls } = stubSandbox(() => ({
      stdout: "ok",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox });
    await tool.execute({ command: "true" }, { cwd: "/ctx/cwd" });
    expect(calls[0]?.cwd).toBe("/ctx/cwd");
  });

  test("ok exit: merges stdout + stderr (with marker) and returns isError=false", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "OUT",
      stderr: "ERR",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox, cwd: "/x" });
    const r = await tool.execute({ command: "node io.js" }, { cwd: "/x" });
    expect(r.isError).toBe(false);
    expect(r.data).toBe("OUT\n--- stderr ---\nERR");
  });

  test("ok exit + empty stderr: no `--- stderr ---` marker", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "only-stdout",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox, cwd: "/x" });
    const r = await tool.execute({ command: "echo" }, { cwd: "/x" });
    expect(r.data).toBe("only-stdout");
    expect(r.data).not.toContain("--- stderr ---");
  });

  test("non-zero exit: prefixes `[exit N]` and sets isError=true", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "boom",
      stderr: "fail",
      exitCode: 2,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox, cwd: "/x" });
    const r = await tool.execute({ command: "false" }, { cwd: "/x" });
    expect(r.isError).toBe(true);
    expect(r.data.startsWith("[exit 2]\n")).toBe(true);
    expect(r.data).toContain("boom");
    expect(r.data).toContain("fail");
  });

  test("timeout: returns timeout message + isError=true (sandbox stdout/stderr discarded)", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: true,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox, cwd: "/x", timeoutMs: 50 });
    const r = await tool.execute({ command: "sleep 10" }, { cwd: "/x" });
    expect(r.isError).toBe(true);
    expect(r.data).toBe("runCommand timeout after 50ms: sleep 10");
  });

  test("truncates very long sandbox output via head + spill marker", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "x".repeat(50_000),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    const tool = createRunCommand({ sandbox, cwd: "/x", maxOutputChars: 100 });
    const r = await tool.execute({ command: "spew" }, { cwd: "/x" });
    expect(r.isError).toBe(false);
    expect(r.data).toContain("lines truncated — full output at");
  });

  test("sandbox path bypasses validate-command (no allowlist required)", async () => {
    const { sandbox } = stubSandbox(() => ({
      stdout: "ran-anyway",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      violations: emptyViolations as any,
    }));
    // No `allowedCommands`. Legacy path would reject this; sandbox path
    // delegates enforcement to the sandbox itself (allowlist is the
    // legacy fallback's contract, not the sandbox's).
    const tool = createRunCommand({ sandbox, cwd: "/x" });
    const r = await tool.execute(
      { command: "rm -rf /tmp/some-allowed-write-target" },
      { cwd: "/x" },
    );
    expect(r.isError).toBe(false);
    expect(r.data).toBe("ran-anyway");
  });
});

describe("createRunCommand (legacy fallback still wired)", () => {
  test("returns a Tool when no sandbox is supplied (backward compat)", () => {
    const tool = createRunCommand({ allowedCommands: ["echo hi"] });
    expect(tool.name).toBe("runCommand");
    expect(typeof tool.execute).toBe("function");
  });
});
