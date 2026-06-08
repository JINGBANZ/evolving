/**
 * Functional sandbox self-test used by {@link sandboxPreflight}.
 *
 * Builds a minimal throwaway profile over a temp dir and runs `true` through the
 * *real* sandbox path (ASRT → bwrap on Linux). It returns whether a minimal
 * sandbox can actually be constructed and entered on this host.
 *
 * Why a real spawn rather than another kernel-flag read: the static checks in
 * `preflight.ts` are *proxies*. They can confirm `bwrap` exists and that
 * `unprivileged_userns_clone` is on, but they cannot see Ubuntu 24.04's AppArmor
 * user-namespace policy, which lets bwrap create a namespace yet strips the
 * capabilities ASRT's seccomp step needs (a bare `bwrap … true` succeeds; only
 * the seccomp-bearing spawn fails). The only signal that can't be fooled is to
 * actually build a sandbox and enter it — which is exactly what this does. ASRT
 * applies its seccomp filter regardless of the profile's filesystem rules, so a
 * deliberately minimal profile still exercises the exact step that breaks.
 *
 * The profile is hand-built rather than via `buildSandboxProfile` on purpose:
 * that builder encodes the real git-worktree layout (a `.git` *pointer file* in
 * the worktree plus a `.git` *directory* in the user repo), which a throwaway
 * temp dir doesn't have — pointing both at one dir makes bwrap try to bind `.git`
 * as a file and a directory at once. The probe only needs a writable scratch
 * dir, so it asks for exactly that.
 *
 * Isolated in its own module (and excluded from the coverage threshold in
 * `bunfig.toml`, like `src/orchestrator/run-cycle.ts`) because it can only run
 * against a real sandbox: `sandboxPreflight`'s unit tests inject a fake probe to
 * cover the decision logic, and this real path is exercised by the
 * `EVOLVING_E2E_SANDBOX` integration tripwire and by `evolving init` on a host
 * that actually has the sandbox.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxManager, resetSandboxRuntime } from "./manager.js";
import type { SandboxProfile } from "./profile.js";

/** Wall-clock cap for the probe spawn; bwrap setup is sub-second in practice. */
const PROBE_TIMEOUT_MS = 10_000;

export async function verifySandboxSpawn(): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), "evolving-preflight-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  try {
    // Minimal profile: default-allow reads, the scratch dir writable, no git or
    // credential rules, no network. Enough for bwrap to stand up a sandbox and
    // run `true` — which is all we need to probe the userns + seccomp path.
    // `network: "deny"` keeps the probe self-contained: it exercises the
    // userns + seccomp path (which is what the AppArmor restriction this probe
    // exists to catch actually breaks) without needing `socat` or starting
    // ASRT's HTTP-proxy/network-bridge processes. Trade-off: it does *not*
    // exercise `network: "allow"` (the config default), so a host where the
    // sandbox itself works but the proxy bridge can't start would still pass
    // preflight and fail at cycle time. That bridge gap is separate from this
    // PR's scope and pre-existing — preflight has never checked `socat` — and
    // the network mode isn't even known yet at `init`-time preflight.
    const profile: SandboxProfile = {
      fsRead: { allow: [], deny: [] },
      fsWrite: { allow: [root], deny: [] },
      allowGitConfig: true,
      network: { mode: "deny" },
      env: { home, tmp, passthrough: [] },
    };
    const manager = createSandboxManager({ profile });
    const r = await manager.spawn({ command: "true", cwd: root, timeoutMs: PROBE_TIMEOUT_MS });
    return r.exitCode === 0 && !r.timedOut && !r.aborted;
  } catch {
    // Any failure to construct/enter the sandbox means the host can't run it.
    return false;
  } finally {
    // Leave ASRT's global singleton uninitialized so the probe's throwaway
    // (deny-network, temp-path) profile never leaks into a later real spawn in
    // the same process — e.g. `evolving init`'s setup command, or the sandbox
    // integration tripwire's own managers, which must re-initialize fresh
    // (notably to wire the network ask-callback for `network: "allow"`).
    await resetSandboxRuntime().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}
