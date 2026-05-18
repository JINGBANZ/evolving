import { describe, expect, mock, test } from "bun:test";
import type {
  SandboxAskCallback,
  SandboxRuntimeConfig,
  SandboxViolationStore,
} from "@anthropic-ai/sandbox-runtime";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime";
import type { AsrtAdapter, SpawnFn } from "../../../src/sandbox/manager.js";
import { createSandboxManager } from "../../../src/sandbox/manager.js";
import { buildSandboxProfile } from "../../../src/sandbox/profile.js";

const baseInputs = {
  userRepoRoot: "/u/repo",
  worktreeRoot: "/u/repo/.evolving/worktrees/abc12345",
  runId: "abc12345",
  sandboxHome: "/u/repo/.evolving/runs/abc12345/sandbox-home",
  sandboxTmp: "/u/repo/.evolving/runs/abc12345/sandbox-tmp",
  network: "allow" as const,
  envPassthrough: ["FOO_BAR"],
  homePath: "/u/forrest",
};

function makeStore(): SandboxViolationStore {
  // Minimal stand-in; only identity matters for the tests.
  return { _kind: "store" } as unknown as SandboxViolationStore;
}

interface Captured {
  initCalls: SandboxRuntimeConfig[];
  initAskCallbacks: Array<SandboxAskCallback | undefined>;
  wrapCalls: Array<{
    command: string;
    binShell?: string;
    customConfig?: Partial<SandboxRuntimeConfig>;
    abortSignal?: AbortSignal;
  }>;
  spawnCalls: Array<{ cmd: string; cwd: string; env: Record<string, string>; signal: AbortSignal }>;
  updateConfigCalls: SandboxRuntimeConfig[];
  cleanupCalls: number;
}

function makeAdapter(opts?: {
  store?: SandboxViolationStore;
  wrapImpl?: (
    cmd: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
  ) => Promise<string>;
}): { adapter: AsrtAdapter; captured: Captured; store: SandboxViolationStore } {
  const captured: Captured = {
    initCalls: [],
    initAskCallbacks: [],
    wrapCalls: [],
    spawnCalls: [],
    updateConfigCalls: [],
    cleanupCalls: 0,
  };
  const store = opts?.store ?? makeStore();
  const adapter: AsrtAdapter = {
    initialize: async (c, askCallback) => {
      captured.initCalls.push(c);
      captured.initAskCallbacks.push(askCallback);
    },
    updateConfig: (c) => {
      captured.updateConfigCalls.push(c);
    },
    wrapWithSandbox: opts?.wrapImpl
      ? async (cmd, binShell, customConfig, abortSignal) => {
          captured.wrapCalls.push({ command: cmd, binShell, customConfig, abortSignal });
          return opts.wrapImpl?.(cmd, binShell, customConfig, abortSignal) as Promise<string>;
        }
      : async (cmd, binShell, customConfig, abortSignal) => {
          captured.wrapCalls.push({ command: cmd, binShell, customConfig, abortSignal });
          return `WRAPPED(${cmd})`;
        },
    cleanupAfterCommand: () => {
      captured.cleanupCalls++;
    },
    getSandboxViolationStore: () => store,
  };
  return { adapter, captured, store };
}

function makeSpawn(
  opts?: {
    impl?: SpawnFn;
    result?: { stdout: string; stderr: string; exitCode: number | null };
  },
  captured?: Captured,
): SpawnFn {
  return async (cmd, runOpts) => {
    captured?.spawnCalls.push({ cmd, ...runOpts });
    if (opts?.impl) return opts.impl(cmd, runOpts);
    return opts?.result ?? { stdout: "out", stderr: "err", exitCode: 0 };
  };
}

describe("createSandboxManager", () => {
  test("initialize is lazy (not called until first spawn)", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    expect(captured.initCalls.length).toBe(0);
  });

  test("spawn: initializes ASRT once across multiple spawn calls", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo 1", cwd: "/work", timeoutMs: 1000 });
    await mgr.spawn({ command: "echo 2", cwd: "/work", timeoutMs: 1000 });
    expect(captured.initCalls.length).toBe(1);
  });

  test("spawn: maps SandboxProfile to SandboxRuntimeConfig with network=allow", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, network: "allow" });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    // ASRT's domainPatternSchema rejects bare "*" / "*.com"-style globs, and
    // the matcher offers no schema-valid wildcard for "allow all" — so both
    // modes serialize as empty arrays. Runtime "allow" semantics are achieved
    // by passing a SandboxAskCallback at initialize time (asserted below).
    expect(captured.initCalls[0]?.network.allowedDomains).toEqual([]);
    expect(captured.initCalls[0]?.network.deniedDomains).toEqual([]);
  });

  test("spawn: network=allow wires an always-allow SandboxAskCallback at initialize", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, network: "allow" });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    const cb = captured.initAskCallbacks[0];
    expect(cb).toBeDefined();
    if (!cb) return;
    // The callback's contract: any host pattern should resolve to true so the
    // empty static allow-list (which would otherwise block every domain)
    // gets unblocked at runtime.
    // biome-ignore lint/suspicious/noExplicitAny: NetworkHostPattern shape is opaque to this test.
    await expect(cb({} as any)).resolves.toBe(true);
  });

  test("spawn: network=deny does NOT pass an ask callback (empty allow-list does the blocking)", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, network: "deny" });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(captured.initAskCallbacks[0]).toBeUndefined();
  });

  test("spawn: maps SandboxProfile to SandboxRuntimeConfig with network=deny", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, network: "deny" });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    // Empty allowedDomains = "block all" per sandbox-manager.js:495.
    expect(captured.initCalls[0]?.network.allowedDomains).toEqual([]);
    expect(captured.initCalls[0]?.network.deniedDomains).toEqual([]);
  });

  test("spawn: produced config passes ASRT's SandboxRuntimeConfigSchema (allow + deny)", async () => {
    for (const mode of ["allow", "deny"] as const) {
      const { adapter, captured } = makeAdapter();
      const profile = buildSandboxProfile({ ...baseInputs, network: mode });
      const mgr = createSandboxManager({
        profile,
        asrt: adapter,
        spawn: makeSpawn(undefined, captured),
        platform: "linux",
      });
      await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
      const cfg = captured.initCalls[0];
      expect(cfg).toBeDefined();
      // Throws ZodError if the produced shape would be rejected by real ASRT
      // (e.g., bare "*" in allowedDomains/deniedDomains).
      expect(() => SandboxRuntimeConfigSchema.parse(cfg)).not.toThrow();
    }
  });

  test("filesystem mapping: allowRead/denyRead/allowWrite/denyWrite passed through verbatim", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    const fs = captured.initCalls[0]?.filesystem;
    expect(fs?.allowRead).toEqual(profile.fsRead.allow);
    expect(fs?.denyRead).toEqual(profile.fsRead.deny);
    expect(fs?.allowWrite).toEqual(profile.fsWrite.allow);
    expect(fs?.denyWrite).toEqual(profile.fsWrite.deny);
  });

  test("filesystem mapping: allowGitConfig forwarded from profile", async () => {
    // The profile sets this to `true` so `git init` inside `sandboxTmp`
    // can write `<tmprepo>/.git/config`. The manager must hand the flag
    // through to ASRT — without that wiring, ASRT keeps its mandatory
    // universal `**\/.git/config` deny and every `git init` fails.
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(captured.initCalls[0]?.filesystem.allowGitConfig).toBe(true);
  });

  test("spawn: HOME is set to profile.env.home in the spawned env", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(captured.spawnCalls[0]?.env.HOME).toBe(profile.env.home);
  });

  test("spawn: PATH/LANG/TERM defaulted when source env lacks them", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000, env: {} });
    const env = captured.spawnCalls[0]?.env ?? {};
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.TERM).toBe("xterm-256color");
  });

  test("spawn: PATH/LANG/TERM use source env when provided", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({
      command: "echo",
      cwd: "/work",
      timeoutMs: 1000,
      env: { PATH: "/custom/bin", LANG: "en_US.UTF-8", TERM: "dumb" },
    });
    const env = captured.spawnCalls[0]?.env ?? {};
    expect(env.PATH).toBe("/custom/bin");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.TERM).toBe("dumb");
  });

  test("spawn: passthrough keys are forwarded when present", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, envPassthrough: ["FOO_BAR", "BAZ"] });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({
      command: "echo",
      cwd: "/work",
      timeoutMs: 1000,
      env: { FOO_BAR: "yes", BAZ: "qux" },
    });
    const env = captured.spawnCalls[0]?.env ?? {};
    expect(env.FOO_BAR).toBe("yes");
    expect(env.BAZ).toBe("qux");
  });

  test("spawn: passthrough keys missing from source are not forwarded", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({ ...baseInputs, envPassthrough: ["FOO_BAR"] });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000, env: {} });
    const env = captured.spawnCalls[0]?.env ?? {};
    expect("FOO_BAR" in env).toBe(false);
  });

  test("spawn: macOS sets TMPDIR to the per-run sandbox-tmp dir", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "darwin",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(captured.spawnCalls[0]?.env.TMPDIR).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
  });

  test("spawn: Linux does NOT set TMPDIR", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect("TMPDIR" in (captured.spawnCalls[0]?.env ?? {})).toBe(false);
  });

  test("spawn: returns stdout/stderr/exitCode from spawn function", async () => {
    const { adapter } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn({ result: { stdout: "hello", stderr: "warn", exitCode: 7 } }),
      platform: "linux",
    });
    const r = await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(r.stdout).toBe("hello");
    expect(r.stderr).toBe("warn");
    expect(r.exitCode).toBe(7);
    expect(r.timedOut).toBe(false);
  });

  test("spawn: passes the wrapped command to the spawn function", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "ls -la", cwd: "/work", timeoutMs: 1000 });
    expect(captured.spawnCalls[0]?.cmd).toBe("WRAPPED(ls -la)");
    expect(captured.wrapCalls[0]?.binShell).toBe("/bin/sh");
  });

  test("spawn: timeout aborts and returns timedOut: true with empty stdout/stderr", async () => {
    const store = makeStore();
    const { adapter, captured } = makeAdapter({ store });
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: async (_cmd, { signal }) => {
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
      platform: "linux",
    });
    const r = await mgr.spawn({ command: "sleep 60", cwd: "/work", timeoutMs: 10 });
    expect(r.timedOut).toBe(true);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(null);
    expect(r.violations).toBe(store);
    // The timeout path returns from the catch block, but cleanup must still
    // run from the `finally` — otherwise ASRT's bwrap mount-point counter
    // leaks across spawns and host mount-point files (`.git/packed-refs`,
    // etc.) accumulate in the user repo.
    expect(captured.cleanupCalls).toBe(1);
  });

  test("spawn: non-timeout error rethrows", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: async () => {
        throw new Error("boom");
      },
      platform: "linux",
    });
    await expect(mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 })).rejects.toThrow(
      "boom",
    );
    // Same invariant on the rethrow path: cleanup runs from `finally`.
    expect(captured.cleanupCalls).toBe(1);
  });

  test("spawn: returns the violations store from ASRT", async () => {
    const store = makeStore();
    const { adapter } = makeAdapter({ store });
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(),
      platform: "linux",
    });
    const r = await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(r.violations).toBe(store);
  });

  test("violations(): returns the singleton store", () => {
    const store = makeStore();
    const { adapter } = makeAdapter({ store });
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(),
      platform: "linux",
    });
    expect(mgr.violations()).toBe(store);
  });

  test("createSandboxManager: defaults platform from process.platform when omitted", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000, env: {} });
    const env = captured.spawnCalls[0]?.env ?? {};
    if (process.platform === "darwin") {
      expect(env.TMPDIR).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
    } else {
      expect("TMPDIR" in env).toBe(false);
    }
  });

  test("spawn: cwd is forwarded to the spawn function", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/some/cwd", timeoutMs: 1000 });
    expect(captured.spawnCalls[0]?.cwd).toBe("/some/cwd");
  });

  test("spawn: defaults to process.env when env is omitted", async () => {
    const { adapter, captured } = makeAdapter();
    process.env.__EVOLVING_TEST_PASSTHROUGH__ = "yes";
    const profile = buildSandboxProfile({
      ...baseInputs,
      envPassthrough: ["__EVOLVING_TEST_PASSTHROUGH__"],
    });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    delete process.env.__EVOLVING_TEST_PASSTHROUGH__;
    expect(captured.spawnCalls[0]?.env.__EVOLVING_TEST_PASSTHROUGH__).toBe("yes");
  });

  test("defaultAsrtAdapter delegates to the ASRT singleton", async () => {
    // bun's `mock.module` is process-global and `mock.restore()` does NOT
    // restore module mocks. Snapshot the real ASRT singleton's bindings
    // first, then re-mock with those bindings at the end so subsequent
    // test files (e.g. the e2e cycle suite, which goes through the
    // sandbox via runTests) don't inherit the WRAPPED(...) stub.
    const realModule = await import("@anthropic-ai/sandbox-runtime");
    const realSandboxManager = realModule.SandboxManager;
    const realSchema = realModule.SandboxRuntimeConfigSchema;
    try {
      const fakeStore = makeStore();
      const initialize = mock(async (_c: SandboxRuntimeConfig) => {});
      const wrapWithSandbox = mock(async (cmd: string) => `WRAPPED(${cmd})`);
      const cleanupAfterCommand = mock(() => {});
      const getSandboxViolationStore = mock(() => fakeStore);
      mock.module("@anthropic-ai/sandbox-runtime", () => ({
        SandboxManager: {
          initialize,
          wrapWithSandbox,
          cleanupAfterCommand,
          getSandboxViolationStore,
        },
      }));
      // Re-import after mocking so the adapter binds to the mocked singleton.
      const mod = await import("../../../src/sandbox/manager.js");
      const cfg: SandboxRuntimeConfig = {
        network: { allowedDomains: ["*"], deniedDomains: [] },
        filesystem: { allowRead: ["/"], denyRead: [], allowWrite: ["/x"], denyWrite: [] },
      };
      await mod.defaultAsrtAdapter.initialize(cfg);
      expect(initialize).toHaveBeenCalledTimes(1);
      const wrapped = await mod.defaultAsrtAdapter.wrapWithSandbox("ls", "/bin/sh");
      expect(wrapped).toBe("WRAPPED(ls)");
      mod.defaultAsrtAdapter.cleanupAfterCommand();
      expect(cleanupAfterCommand).toHaveBeenCalledTimes(1);
      expect(mod.defaultAsrtAdapter.getSandboxViolationStore()).toBe(fakeStore);
    } finally {
      mock.module("@anthropic-ai/sandbox-runtime", () => ({
        SandboxManager: realSandboxManager,
        SandboxRuntimeConfigSchema: realSchema,
      }));
    }
  });

  test("defaultSpawnFn runs a real shell command via Bun.spawn", async () => {
    const mod = await import("../../../src/sandbox/manager.js");
    const ctrl = new AbortController();
    const r = await mod.defaultSpawnFn("printf 'hi'", {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      signal: ctrl.signal,
    });
    expect(r.stdout).toBe("hi");
    expect(r.exitCode).toBe(0);
  });

  test("resetSandboxRuntime delegates to AsrtSandboxManager.reset", async () => {
    const realModule = await import("@anthropic-ai/sandbox-runtime");
    const realSandboxManager = realModule.SandboxManager;
    const realSchema = realModule.SandboxRuntimeConfigSchema;

    const reset = mock(async () => {});
    mock.module("@anthropic-ai/sandbox-runtime", () => ({
      SandboxManager: { reset },
      SandboxRuntimeConfigSchema: realSchema,
    }));
    try {
      const mod = await import("../../../src/sandbox/manager.js");
      await mod.resetSandboxRuntime();
      expect(reset).toHaveBeenCalledTimes(1);
    } finally {
      mock.module("@anthropic-ai/sandbox-runtime", () => ({
        SandboxManager: realSandboxManager,
        SandboxRuntimeConfigSchema: realSchema,
      }));
    }
  });
});
