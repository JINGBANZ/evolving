/**
 * Project-internal wrapper around `@anthropic-ai/sandbox-runtime` (ASRT).
 *
 * Translates a {@link SandboxProfile} (declarative, project-shaped) into ASRT's
 * {@link SandboxRuntimeConfig}, lazily initializes the ASRT singleton on first
 * `spawn()`, runs the wrapped shell command via an injected spawn function, and
 * surfaces stdout/stderr/exitCode/violations/timedOut. ASRT exposes a global
 * singleton `SandboxManager`, so for now we accept that only one sandboxed
 * command runs at a time per process — consistent with the phase-serialized
 * Scout → Worker → Gatekeeper pipeline.
 */

import type { SandboxRuntimeConfig, SandboxViolationStore } from "@anthropic-ai/sandbox-runtime";
import { SandboxManager as AsrtSandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxProfile } from "./profile.js";

export interface SandboxedSpawnOpts {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
}

export interface SandboxedSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  violations: SandboxViolationStore;
  timedOut: boolean;
}

export interface SandboxManager {
  spawn(opts: SandboxedSpawnOpts): Promise<SandboxedSpawnResult>;
  violations(): SandboxViolationStore;
}

export interface AsrtAdapter {
  initialize(config: SandboxRuntimeConfig): Promise<void>;
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
  ): Promise<string>;
  getSandboxViolationStore(): SandboxViolationStore;
}

export type SpawnFn = (
  cmd: string,
  opts: { cwd: string; env: Record<string, string>; signal: AbortSignal },
) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

export const defaultAsrtAdapter: AsrtAdapter = {
  initialize: (c) => AsrtSandboxManager.initialize(c),
  wrapWithSandbox: (cmd, binShell, customConfig, abortSignal) =>
    AsrtSandboxManager.wrapWithSandbox(cmd, binShell, customConfig, abortSignal),
  getSandboxViolationStore: () => AsrtSandboxManager.getSandboxViolationStore(),
};

export const defaultSpawnFn: SpawnFn = async (cmd, { cwd, env, signal }) => {
  const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
};

function profileToAsrtConfig(p: SandboxProfile): SandboxRuntimeConfig {
  // ASRT's domainPatternSchema rejects bare "*" and "*.com"-style broad globs
  // (sandbox-config.js:10-40), and the matcher only accepts exact domains or
  // "*.example.com" suffix patterns (sandbox-manager.js:43-58). There is no
  // schema-valid wildcard for "allow all". An empty allowedDomains array means
  // "block all" (sandbox-manager.js:495). Both modes therefore use empty
  // arrays — schema-valid, and "deny" semantics are correct out of the box.
  // Runtime "allow" semantics require passing a SandboxAskCallback to
  // SandboxManager.initialize that returns true; that wiring is deferred to
  // the integration layer (Task 8+) and not expressed in the static config.
  const network: SandboxRuntimeConfig["network"] = { allowedDomains: [], deniedDomains: [] };
  return {
    network,
    filesystem: {
      allowRead: p.fsRead.allow,
      denyRead: p.fsRead.deny,
      allowWrite: p.fsWrite.allow,
      denyWrite: p.fsWrite.deny,
    },
  };
}

/**
 * Build the spawned env using an allowlist-by-default approach. Note: the
 * profile's `scrubPatterns` are intentionally NOT consulted here — denylist
 * scrubbing is strictly weaker than the allowlist we already enforce.
 */
function filterEnv(
  source: Record<string, string | undefined>,
  profile: SandboxProfile,
  platform: NodeJS.Platform,
): Record<string, string> {
  const out: Record<string, string> = {
    PATH: source.PATH ?? "/usr/bin:/bin",
    LANG: source.LANG ?? "C.UTF-8",
    TERM: source.TERM ?? "xterm-256color",
    HOME: profile.env.home,
  };
  if (platform === "darwin") {
    out.TMPDIR = profile.env.home.replace(/\.home$/, ".tmp");
  }
  for (const key of profile.env.passthrough) {
    const val = source[key];
    if (val != null) out[key] = val;
  }
  return out;
}

export interface CreateSandboxManagerOpts {
  profile: SandboxProfile;
  asrt?: AsrtAdapter;
  spawn?: SpawnFn;
  platform?: NodeJS.Platform;
}

export function createSandboxManager(opts: CreateSandboxManagerOpts): SandboxManager {
  const profile = opts.profile;
  const asrt = opts.asrt ?? defaultAsrtAdapter;
  const spawnFn = opts.spawn ?? defaultSpawnFn;
  const platform = opts.platform ?? process.platform;
  let initialized = false;

  return {
    async spawn(spawnOpts) {
      if (!initialized) {
        await asrt.initialize(profileToAsrtConfig(profile));
        initialized = true;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), spawnOpts.timeoutMs);
      const sourceEnv = spawnOpts.env ?? process.env;
      const filteredEnv = filterEnv(sourceEnv, profile, platform);
      try {
        const wrapped = await asrt.wrapWithSandbox(
          spawnOpts.command,
          "/bin/sh",
          undefined,
          ctrl.signal,
        );
        const r = await spawnFn(wrapped, {
          cwd: spawnOpts.cwd,
          env: filteredEnv,
          signal: ctrl.signal,
        });
        return {
          stdout: r.stdout,
          stderr: r.stderr,
          exitCode: r.exitCode,
          violations: asrt.getSandboxViolationStore(),
          timedOut: false,
        };
      } catch (err) {
        if (ctrl.signal.aborted) {
          return {
            stdout: "",
            stderr: "",
            exitCode: null,
            violations: asrt.getSandboxViolationStore(),
            timedOut: true,
          };
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
    violations() {
      return asrt.getSandboxViolationStore();
    },
  };
}
