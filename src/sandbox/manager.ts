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

import type {
  SandboxAskCallback,
  SandboxRuntimeConfig,
  SandboxViolationStore,
} from "@anthropic-ai/sandbox-runtime";
import { SandboxManager as AsrtSandboxManager } from "@anthropic-ai/sandbox-runtime";
import { rgPath } from "@vscode/ripgrep";
import { AbortTimeoutGuard } from "../agent-runtime/adapters/abort-guard.js";
import type { SandboxProfile } from "./profile.js";

export interface SandboxedSpawnOpts {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  /**
   * Optional caller-owned AbortSignal. Chained into the per-call timeout
   * controller so an external abort kills the spawned child immediately.
   * When the signal fires (or is already aborted on entry) the spawn
   * returns the same `timedOut: true` shape as a wall-clock timeout —
   * externally-cancelled and timed-out are equivalent from the caller's
   * perspective (no result, no exit code, cleanup ran). The orchestrator
   * threads its cycle-level signal (M1.2/M1.3) through here so SIGINT
   * tears down test-runner / metrics / bash-tool / preflight subprocesses
   * alongside the agent.
   */
  signal?: AbortSignal;
}

export interface SandboxedSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  violations: SandboxViolationStore;
  /**
   * True when the per-call abort controller fired because the wall-clock
   * timeout elapsed. Mutually exclusive with `aborted`: a single spawn
   * resolves as exactly one of "ok", "aborted", or "timedOut".
   */
  timedOut: boolean;
  /**
   * True when the caller-supplied {@link SandboxedSpawnOpts.signal} fired
   * (or was already aborted on entry) and the spawn returned without
   * producing a result. Distinguishing this from `timedOut` lets callers
   * (e.g. `runCycle` setup/baseline/post-work test paths) treat external
   * cancellation as the user's intent rather than as a misleading "command
   * timed out after Nms" crash.
   */
  aborted: boolean;
}

export interface SandboxManager {
  spawn(opts: SandboxedSpawnOpts): Promise<SandboxedSpawnResult>;
  violations(): SandboxViolationStore;
}

export interface AsrtAdapter {
  initialize(config: SandboxRuntimeConfig, askCallback?: SandboxAskCallback): Promise<void>;
  // ASRT's `initialize` is a one-shot global singleton — the second call
  // is a no-op even if the new profile differs. `updateConfig` overrides
  // the singleton's stored config so a per-cycle / per-test profile
  // actually takes effect when the same Node process initialized ASRT
  // earlier with a different profile.
  updateConfig(config: SandboxRuntimeConfig): void;
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
  ): Promise<string>;
  // On Linux, bwrap creates empty files on the host filesystem as mount
  // points for non-existent deny paths (e.g. `.git/packed-refs`,
  // `.git/refs/remotes`). ASRT tracks them in an internal set and
  // expects the caller to invoke this after each sandboxed command exits
  // so the files don't leak. Without it, every cycle's wrap leaves
  // ghost dotfiles in the user repo and bumps an internal active-sandbox
  // counter that never decrements — eventually breaking subsequent
  // cycles' bwrap setup. No-op on macOS.
  cleanupAfterCommand(): void;
  getSandboxViolationStore(): SandboxViolationStore;
}

export type SpawnFn = (
  cmd: string,
  opts: { cwd: string; env: Record<string, string>; signal: AbortSignal },
) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

export const defaultAsrtAdapter: AsrtAdapter = {
  initialize: (c, askCallback) => AsrtSandboxManager.initialize(c, askCallback),
  updateConfig: (c) => AsrtSandboxManager.updateConfig(c),
  wrapWithSandbox: (cmd, binShell, customConfig, abortSignal) =>
    AsrtSandboxManager.wrapWithSandbox(cmd, binShell, customConfig, abortSignal),
  cleanupAfterCommand: () => AsrtSandboxManager.cleanupAfterCommand(),
  getSandboxViolationStore: () => AsrtSandboxManager.getSandboxViolationStore(),
};

/**
 * Tear down ASRT's global singleton — kills the network bridge processes,
 * stops the log monitor, clears mount-point cleanup state, and (most
 * importantly for tests) wipes the in-memory `sandboxAskCallback` that the
 * HTTP proxy filter closed over at startup time. After this, the next
 * `createSandboxManager().spawn()` re-initializes ASRT from scratch with
 * the new manager's profile and ask-callback.
 *
 * Call this between test cases that exercise different `network` modes in
 * the same Node process — without it, the first test's callback leaks
 * into every subsequent test (per the ASRT comment at
 * `sandbox-manager.js:580`: "the proxy servers capture parentProxy by
 * value at creation, so changes here take effect only on re-initialize").
 *
 * Production CLIs (`evolving init`, `evolving run`) don't need this — each
 * invocation is its own process and gets a fresh singleton.
 */
export async function resetSandboxRuntime(): Promise<void> {
  await AsrtSandboxManager.reset();
}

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
  // arrays here — schema-valid, and "deny" semantics are correct out of the box.
  // Runtime "allow" semantics are realized by passing the always-allow
  // SandboxAskCallback (see {@link allowAllAskCallback}) to ASRT's
  // `initialize`; ASRT calls that callback for any domain not on the static
  // allow list and routes the connection when it returns `true`.
  // ASRT gates local TCP listeners separately from outbound/domain access and
  // defaults `allowLocalBinding` to false. `network: "allow"` is Evolving's
  // unrestricted mode, so it must also permit test/dev servers to bind an
  // ephemeral localhost port. Keep binding disabled in deny mode.
  const network: SandboxRuntimeConfig["network"] = {
    allowedDomains: [],
    deniedDomains: [],
    allowLocalBinding: p.network.mode === "allow",
  };
  return {
    network,
    // ASRT uses ripgrep to discover mandatory deny paths on Linux and checks
    // for it on every supported platform. Point it at Evolving's pinned,
    // platform-specific binary so users do not need a system-wide `rg`.
    ripgrep: { command: rgPath },
    filesystem: {
      allowRead: p.fsRead.allow,
      denyRead: p.fsRead.deny,
      allowWrite: p.fsWrite.allow,
      denyWrite: p.fsWrite.deny,
      // Drop ASRT's universal `**\/.git/config` write deny. See
      // {@link SandboxProfile.allowGitConfig} for why this is safe in
      // evolving's profile.
      allowGitConfig: p.allowGitConfig,
    },
  };
}

/**
 * `SandboxAskCallback` that unconditionally permits any host ASRT asks about.
 * Used when the project's profile is `network: "allow"` — without it, the
 * empty `allowedDomains` array silently functions as "block all", because
 * ASRT's static config has no schema-valid "allow everything" wildcard.
 *
 * The "allow" mode is the relaxed/legacy posture; users who want isolation
 * configure `network: "deny"`, in which case no ask callback is wired and
 * the empty allow-list does its intended block-all work.
 */
const allowAllAskCallback: SandboxAskCallback = async () => true;

/**
 * Build the spawned env using an allowlist-by-default approach: the child
 * starts from an empty environment and receives only the managed keys below
 * plus any vars the user explicitly opted into via `passthrough`. This is the
 * sole env-isolation enforcement — nothing is inherited from the orchestrator's
 * `process.env`, so credential-bearing vars (regardless of name) never reach
 * the sandbox unless named. An allowlist is strictly stronger than scrubbing a
 * denylist of secret-looking names, which fails open for any var it didn't
 * anticipate.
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
  // `LC_*` locale variables come along with `LANG` per the documented allow
  // set in `wiki/sandbox.md`. Forward every present `LC_*` verbatim — these
  // are non-secret locale category overrides (LC_ALL, LC_CTYPE, LC_TIME…).
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith("LC_") && val != null) out[key] = val;
  }
  // Force TMPDIR to the sandbox-private tmp on the two platforms the sandbox
  // supports (Windows-native is rejected at preflight). macOS always has TMPDIR
  // set by the OS, and on Linux the orchestrator can inherit one from its
  // parent (e.g. a Claude Code session, where ASRT injects `/tmp/claude`); in
  // both cases the inherited value points outside the sandbox mount, so a
  // toolchain that consults `$TMPDIR` would write to a path the sandbox can't
  // reach. Overriding it keeps temp files in the per-run state dir.
  if (platform === "linux" || platform === "darwin") {
    out.TMPDIR = profile.env.tmp;
  }
  // Passthrough must not clobber the keys we explicitly manage above:
  // a user accidentally listing "HOME" in `runtime.env.passthrough` would
  // otherwise un-do the `$HOME` rewrite into the sandbox-private
  // `.evolving/runs/<runId>/sandbox-home/` and leak their real home
  // directory into the sandbox. Same logic for PATH/LANG/TERM/TMPDIR and the
  // forwarded `LC_*` locale vars — those have intentional sandbox values.
  // Derive the managed set from the keys actually assigned to `out` so it can
  // never drift from them (a hardcoded list silently leaking the real value
  // the moment the two disagree).
  const managed = new Set(Object.keys(out));
  for (const key of profile.env.passthrough) {
    if (managed.has(key)) continue;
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
      // TOCTOU-safe abort + timeout wiring (shared with the codex adapter).
      // The guard registers the external-abort listener BEFORE
      // re-checking `signal.aborted`, closing the pre-abort race the old
      // hand-rolled block left open, and exposes the precedence-resolved
      // outcome (external abort wins over timeout) via `settle()`.
      const guard = new AbortTimeoutGuard(spawnOpts.signal, spawnOpts.timeoutMs);
      // Pre-flight check: if the caller already aborted before we tried,
      // skip ASRT initialize/wrap/spawn entirely. `aborted: true` (and
      // `timedOut: false`) distinguishes this from a wall-clock timeout —
      // callers that map crashes from one but not the other (e.g.
      // `runCycle` treats a wall-clock setup timeout as a crash but an
      // external abort as the user's Ctrl+C) need the discriminator.
      if (guard.preAborted) {
        return {
          stdout: "",
          stderr: "",
          exitCode: null,
          violations: asrt.getSandboxViolationStore(),
          timedOut: false,
          aborted: true,
        };
      }
      const asrtConfig = profileToAsrtConfig(profile);
      if (!initialized) {
        const askCallback = profile.network.mode === "allow" ? allowAllAskCallback : undefined;
        await asrt.initialize(asrtConfig, askCallback);
        initialized = true;
      }
      // `initialize` is a one-shot global singleton in ASRT; if a prior
      // consumer in the same Node process initialized it with a different
      // profile, our `initialize` call above would have been a silent
      // no-op and the singleton would still hold the prior config (and,
      // worse, prior absolute paths that may no longer exist on disk —
      // bwrap's `existsSync` filter then drops every writeAllow entry,
      // leaving the agent's worktree read-only). `updateConfig` is the
      // sanctioned escape hatch — it refreshes the stored filesystem
      // policy so wrapWithSandbox below sees this manager's profile.
      asrt.updateConfig(asrtConfig);
      const sourceEnv = spawnOpts.env ?? process.env;
      const filteredEnv = filterEnv(sourceEnv, profile, platform);
      // ASRT's wrapper hardcodes a `TMPDIR` override into the sandboxed
      // command via an `env` invocation, sourced from
      // `process.env.CLAUDE_TMPDIR` (default `/tmp/claude`). That override
      // clobbers the TMPDIR we set in the spawn env, so the only way to point
      // bun/cargo/etc. at our worktree-private tmp is to set CLAUDE_TMPDIR on
      // this orchestrator's own process before `wrapWithSandbox` reads it.
      // This injection isn't macOS-specific: under a Claude Code session on
      // Linux, ASRT applies it too, and `/tmp/claude` is unmounted inside the
      // sandbox — so we set it on both supported platforms. Restored after the
      // spawn so a value set by the host shell isn't lost across calls.
      const priorClaudeTmpdir = process.env.CLAUDE_TMPDIR;
      if (platform === "linux" || platform === "darwin") {
        process.env.CLAUDE_TMPDIR = profile.env.tmp;
      }
      try {
        const wrapped = await asrt.wrapWithSandbox(
          spawnOpts.command,
          "/bin/sh",
          undefined,
          guard.abortSignal,
        );
        const r = await spawnFn(wrapped, {
          cwd: spawnOpts.cwd,
          env: filteredEnv,
          signal: guard.abortSignal,
        });
        return {
          stdout: r.stdout,
          stderr: r.stderr,
          exitCode: r.exitCode,
          violations: asrt.getSandboxViolationStore(),
          timedOut: false,
          aborted: false,
        };
      } catch (err) {
        // `settle()` resolves the precedence (external abort wins over
        // timeout when both fired in a tight race) and returns `null` when
        // neither did — in which case the error is a real failure to
        // rethrow rather than a cancellation.
        const outcome = guard.settle();
        if (outcome !== null) {
          return {
            stdout: "",
            stderr: "",
            exitCode: null,
            violations: asrt.getSandboxViolationStore(),
            timedOut: outcome === "timeout",
            aborted: outcome === "aborted",
          };
        }
        throw err;
      } finally {
        // Idempotent: clears the timer and detaches the external-abort
        // listener on the success / rethrow paths too (the catch above may
        // have already called it).
        guard.settle();
        if (priorClaudeTmpdir === undefined) delete process.env.CLAUDE_TMPDIR;
        else process.env.CLAUDE_TMPDIR = priorClaudeTmpdir;
        // Decrement ASRT's active-sandbox counter and remove any host
        // mount-point files bwrap created for non-existent deny paths.
        // Skipping this leaks empty files into the user repo (e.g.
        // `.git/packed-refs`, `.git/refs/remotes`) and bumps an internal
        // counter that never decrements.
        asrt.cleanupAfterCommand();
      }
    },
    violations() {
      return asrt.getSandboxViolationStore();
    },
  };
}
