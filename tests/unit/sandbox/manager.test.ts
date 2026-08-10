import { describe, expect, mock, test } from "bun:test";
import type {
  SandboxAskCallback,
  SandboxRuntimeConfig,
  SandboxViolationStore,
} from "@anthropic-ai/sandbox-runtime";
import { SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime";
import { rgPath } from "@vscode/ripgrep";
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
  homePath: "/u/example",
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
    expect(captured.initCalls[0]?.network.allowLocalBinding).toBe(true);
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
    expect(captured.initCalls[0]?.network.allowLocalBinding).toBe(false);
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

  test("spawn: points ASRT at Evolving's bundled ripgrep binary", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000, env: { PATH: "" } });
    expect(captured.initCalls[0]?.ripgrep).toEqual({ command: rgPath });
    expect(captured.updateConfigCalls[0]?.ripgrep).toEqual({ command: rgPath });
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

  test("spawn: passthrough keys colliding with managed env keys do NOT clobber them", async () => {
    // Security regression: a profile that lists a managed key (HOME, PATH,
    // LANG, TERM, TMPDIR) in `envPassthrough` must not be able to
    // overwrite the sandbox-private value with the user's real one. The
    // managed set is derived from the keys assigned to `out`, so this holds
    // even if a new managed key is added later.
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile({
      ...baseInputs,
      envPassthrough: ["HOME", "PATH", "LANG", "TERM", "TMPDIR"],
    });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "darwin",
    });
    await mgr.spawn({
      command: "echo",
      cwd: "/work",
      timeoutMs: 1000,
      env: {
        HOME: "/real/home",
        PATH: "/real/bin",
        LANG: "real_LANG",
        TERM: "real-term",
        TMPDIR: "/real/tmp",
      },
    });
    const env = captured.spawnCalls[0]?.env ?? {};
    expect(env.HOME).toBe(profile.env.home);
    expect(env.PATH).toBe("/real/bin"); // sourced into out, not the real-home leak
    expect(env.LANG).toBe("real_LANG");
    expect(env.TERM).toBe("real-term");
    expect(env.TMPDIR).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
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

  test("spawn: Linux sets TMPDIR to the per-run sandbox-tmp dir", async () => {
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(captured.spawnCalls[0]?.env.TMPDIR).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
  });

  test("spawn: points ASRT's TMPDIR injection at the sandbox-tmp via CLAUDE_TMPDIR (Linux)", async () => {
    // Regression: ASRT injects `env TMPDIR=$CLAUDE_TMPDIR` (default
    // `/tmp/claude`) into the wrapped command on Linux too — e.g. under a
    // Claude Code session — and that path is unmounted in the sandbox. The
    // manager must set CLAUDE_TMPDIR to the sandbox-tmp before `wrapWithSandbox`
    // reads it, then restore the prior value.
    let claudeTmpdirAtWrap: string | undefined = "UNSET";
    const { adapter, captured } = makeAdapter({
      wrapImpl: async (cmd) => {
        claudeTmpdirAtWrap = process.env.CLAUDE_TMPDIR;
        return `WRAPPED(${cmd})`;
      },
    });
    const priorEnv = process.env.CLAUDE_TMPDIR;
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
    expect(claudeTmpdirAtWrap).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
    expect(process.env.CLAUDE_TMPDIR).toBe(priorEnv);
  });

  test("spawn: restores a pre-existing host CLAUDE_TMPDIR after the spawn", async () => {
    // Exercises the restore `else` branch: a host-set CLAUDE_TMPDIR must be
    // overridden during the wrap and reassigned to its exact prior value after.
    const sentinel = "/host/preset/tmp";
    const prior = process.env.CLAUDE_TMPDIR;
    process.env.CLAUDE_TMPDIR = sentinel;
    try {
      let claudeTmpdirAtWrap: string | undefined = "UNSET";
      const { adapter, captured } = makeAdapter({
        wrapImpl: async (cmd) => {
          claudeTmpdirAtWrap = process.env.CLAUDE_TMPDIR;
          return `WRAPPED(${cmd})`;
        },
      });
      const profile = buildSandboxProfile(baseInputs);
      const mgr = createSandboxManager({
        profile,
        asrt: adapter,
        spawn: makeSpawn(undefined, captured),
        platform: "linux",
      });
      await mgr.spawn({ command: "echo", cwd: "/work", timeoutMs: 1000 });
      expect(claudeTmpdirAtWrap).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
      expect(process.env.CLAUDE_TMPDIR).toBe(sentinel);
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_TMPDIR;
      else process.env.CLAUDE_TMPDIR = prior;
    }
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
    // Wall-clock timeout: `timedOut: true` (runtime crash) and `aborted: false`
    // — the discriminator the orchestrator uses to decide whether to record
    // a `phase: setup` crash vs short-circuit to interrupted.
    expect(r.timedOut).toBe(true);
    expect(r.aborted).toBe(false);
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

  test("spawn: mid-flight external abort kills the spawned child", async () => {
    // The fake `spawnFn` only resolves when its `signal` fires — proves the
    // manager chained the external signal into the per-call controller (and,
    // by extension, into `defaultSpawnFn` → `Bun.spawn`'s `signal` option).
    const store = makeStore();
    const { adapter, captured } = makeAdapter({ store });
    const profile = buildSandboxProfile(baseInputs);
    let childSawAbort = false;
    let resolveSubscribed: () => void = () => {};
    const subscribed = new Promise<void>((res) => {
      resolveSubscribed = res;
    });
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: async (_cmd, { signal }) => {
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            childSawAbort = true;
            reject(new Error("aborted"));
          });
          // Signal that the child has subscribed; the caller can now abort
          // without racing the listener registration.
          resolveSubscribed();
        });
      },
      platform: "linux",
    });
    const external = new AbortController();
    const promise = mgr.spawn({
      command: "sleep 60",
      cwd: "/work",
      timeoutMs: 60_000,
      signal: external.signal,
    });
    await subscribed;
    external.abort();
    const r = await promise;
    expect(childSawAbort).toBe(true);
    // Externally-cancelled is distinguishable from wall-clock timeout via
    // the `aborted` flag; orchestrator callers (run-cycle setup / baseline
    // / post-work / metrics) treat the two differently — abort is the
    // user's intent, timeout is a runtime crash.
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(null);
    // Cleanup must still fire on the external-abort path so ASRT's bwrap
    // mount-point counter / host mount-point files don't leak.
    expect(captured.cleanupCalls).toBe(1);
  });

  test("spawn: pre-aborted external signal short-circuits before ASRT initialize", async () => {
    // Verifies the entry-time short-circuit doesn't even initialize ASRT
    // or wrap the command — important because the orchestrator's two-stage
    // Ctrl+C may abort the cycle's signal mid-loop, and subsequent
    // sandbox.spawn calls on that already-aborted signal should be no-ops
    // rather than re-initializing the singleton just to immediately tear
    // it down.
    const store = makeStore();
    const { adapter, captured } = makeAdapter({ store });
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    const external = AbortSignal.abort();
    const r = await mgr.spawn({
      command: "echo hi",
      cwd: "/work",
      timeoutMs: 1000,
      signal: external,
    });
    // Pre-aborted signal: `aborted: true` (caller intent) NOT `timedOut: true`
    // (wall-clock crash) so orchestrator callers can short-circuit cleanly.
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(null);
    expect(r.violations).toBe(store);
    // No init, no wrap, no spawn, no cleanup — pure short-circuit.
    expect(captured.initCalls.length).toBe(0);
    expect(captured.wrapCalls.length).toBe(0);
    expect(captured.spawnCalls.length).toBe(0);
    expect(captured.cleanupCalls).toBe(0);
  });

  test("spawn: external-signal listener is removed after the call", async () => {
    // Without `removeEventListener` in the `finally` path, an
    // orchestrator-scoped signal (cycle-wide) would accumulate one dangling
    // listener per spawn — baseline tests + N metrics + bash-tool calls
    // + post-work tests can be a dozen-plus per cycle.
    const { adapter, captured } = makeAdapter();
    const profile = buildSandboxProfile(baseInputs);
    const mgr = createSandboxManager({
      profile,
      asrt: adapter,
      spawn: makeSpawn(undefined, captured),
      platform: "linux",
    });
    const external = new AbortController();
    // Spy on the abort-event listener bookkeeping.
    let added = 0;
    let removed = 0;
    const origAdd = external.signal.addEventListener.bind(external.signal);
    const origRemove = external.signal.removeEventListener.bind(external.signal);
    external.signal.addEventListener = ((type: string, listener: EventListener) => {
      if (type === "abort") added++;
      return origAdd(type, listener);
    }) as typeof external.signal.addEventListener;
    external.signal.removeEventListener = ((type: string, listener: EventListener) => {
      if (type === "abort") removed++;
      return origRemove(type, listener);
    }) as typeof external.signal.removeEventListener;
    await mgr.spawn({
      command: "echo",
      cwd: "/work",
      timeoutMs: 1000,
      signal: external.signal,
    });
    expect(added).toBe(1);
    expect(removed).toBe(1);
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
    if (process.platform === "linux" || process.platform === "darwin") {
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
      const updateConfig = mock((_c: SandboxRuntimeConfig) => {});
      const wrapWithSandbox = mock(async (cmd: string) => `WRAPPED(${cmd})`);
      const cleanupAfterCommand = mock(() => {});
      const getSandboxViolationStore = mock(() => fakeStore);
      mock.module("@anthropic-ai/sandbox-runtime", () => ({
        SandboxManager: {
          initialize,
          updateConfig,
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
      mod.defaultAsrtAdapter.updateConfig(cfg);
      expect(updateConfig).toHaveBeenCalledTimes(1);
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
