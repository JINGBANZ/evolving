# 017. `@anthropic-ai/sandbox-runtime` for OS process isolation

**Status:** accepted

## Context

The worktree-sandbox redesign ([ADR 015](./015-worktree-sandbox-architecture.md)) makes OS-level process isolation a hard requirement. The threat model is not an untrusted user repo — the user owns it — but the fact that the Worker rewrites that repo every cycle, unattended, and the orchestrator executes the freshly-written code before any review: the authoritative test run, scalar metric commands, and the setup command at `init` all execute agent-edited Makefiles, tests, and source. Those orchestrator-side spawns therefore need the same kernel-level confinement as the Worker's own `runCommand` — otherwise agent-authored code runs unconfined simply by being executed by the orchestrator rather than the agent. The confinement that's strictly load-bearing is the write side: no path-level access outside the worktree, no writes to the user's `.git/` config or hooks, no reach into sibling repositories. Read-denying credential files (`~/.ssh`, `~/.aws`) and scrubbing secret env vars are defense-in-depth on the same enforcement layer — cheap to apply, and the only thing standing between an exfiltration attempt by agent-authored code (or a compromised dependency) and the secret, in a loop where no human watches each run.

Three classes of solution were on the table:

1. **A managed sandbox library** — handles bwrap on Linux/WSL2, `sandbox-exec` on macOS, profile compilation, violation event surfacing.
2. **Custom seccomp / Landlock profiles**, hand-rolled per platform.
3. **Container-based isolation** (Docker, Podman) per cycle.

`@anthropic-ai/sandbox-runtime` (ASRT, Apache-2.0) is the same package Claude Code ships in production. Currently `0.0.49` under the `anthropic-experimental` namespace — pre-1.0, but actively maintained and battle-tested at scale. It exposes a `SandboxManager` that consumes a Zod-validated `SandboxRuntimeConfig` and dispatches to bwrap or `sandbox-exec`, plus a `SandboxViolationStore` we plumb into the cycle log so every blocked operation is recorded as supporting evidence.

## Decision

Use `@anthropic-ai/sandbox-runtime`, pinned to a specific version in `package.json`. We hold our own Zod schema (`SandboxProfile`) for the project-shaped policy and translate to ASRT's `SandboxRuntimeConfig` at call time, so a breaking change in ASRT's config shape surfaces as a Zod error at our build, not as silent runtime escape.

Concrete touchpoints:

- `src/sandbox/manager.ts` — thin wrapper over ASRT's `SandboxManager`. Lazy-initializes on first `spawn` (passing an always-allow `SandboxAskCallback` for `network: "allow"` to compensate for ASRT's lack of a wildcard allow-domain primitive). DI seams (`asrt`, `spawn`, `platform`) for unit tests.
- `src/sandbox/profile.ts` — pure builder: `(userRepoRoot, worktreePath, runtimeConfig) → SandboxProfile`. Encodes our deny / allow lists, env scrub, network policy.
- `src/sandbox/preflight.ts` — `init`-time platform check. Calls ASRT's `dependencyCheck` for the platform-specific binary, plus an extra Linux check for `/proc/sys/kernel/unprivileged_userns_clone == 1`.
- `src/sandbox/violations.ts` — pure summarizer collapsing raw violation events into the `ViolationSummary` shape on each cycle log entry.

See [`sandbox.md`](../sandbox.md) for the policy details (deny-write list, deny-read list, allow-set, env scrub patterns) and [specification.md §4](../specification.md) for the spec text.

## Alternatives considered

- **Custom seccomp / Landlock profiles.** Rejected: too brittle. Cross-platform parity (Linux + macOS) means writing two unrelated implementations, neither of which we have leverage in. ASRT abstracts the platform split; rolling our own would land us maintaining a sandboxing layer that isn't core to the project. (Landlock has one upside worth recording: being a userns-free LSM, it is *not* subject to the Ubuntu 24.04 unprivileged-user-namespace restriction that bwrap has to work around — see [sandbox.md](../sandbox.md#ubuntu-2404-apparmor-user-namespace-restriction). It stays rejected as a *replacement* because it's Linux-only and coarser than ASRT's policy and can't cover macOS, but it is the natural candidate if a future Linux defense-in-depth layer is ever wanted.)
- **Docker containers per cycle.** Rejected: too heavy. Container start latency adds seconds to every cycle; users have to install and configure Docker; CI matrices balloon; macOS requires a VM. Process-level sandboxing gives equivalent filesystem and network isolation at near-zero startup cost.
- **No sandbox; rely on TS-layer tool checks.** Rejected: that's the model the redesign exists to replace. See [ADR 015](./015-worktree-sandbox-architecture.md) for why TS-only enforcement leaks at the `runCommand` boundary.
- **Build our own thin wrapper directly over `bwrap`/`sandbox-exec`.** Tempting, but ASRT already does this at production quality with violation event surfacing, network ask-callback semantics, and macOS `TMPDIR` handling we'd otherwise re-derive. The pinned-version posture mitigates the experimental-namespace risk.

## Consequences

**Easier:**
- Filesystem and network policy enforcement is one well-tested dependency away. Both Linux and macOS work out of the box (within ASRT's coverage).
- Violation events flow into the cycle log automatically. The per-cycle violations column in `evolving history` (S-R3-4 visibility) is a direct consumer of ASRT's `SandboxViolationStore`.
- Defense-in-depth: even orchestrator-owned spawns (test runner, metric runner, setup) flow through the same sandbox config as the agent's `runCommand`. A Makefile bug that reads `~/.aws/credentials` produces the same violation regardless of who triggered the spawn.

**Harder:**
- Pre-1.0 stability. ASRT's API may break across minor versions. We pin, manually audit upgrade diffs, and hold our own Zod schema as the contract surface.
- Sandbox bypasses are real (Codex CLI hit GHSA-w5fx-fh39-j5rw at v0.38.0). The model is defense-in-depth, not perfect. The residual risk surface is documented in [sandbox.md](../sandbox.md).
- Linux corp distros that disable unprivileged user namespaces fail preflight. No silent fallback; users either enable `unprivileged_userns_clone=1` or use macOS.
- Windows-native is not supported in v1; users must use WSL2 (which ASRT covers via bwrap).
- A Linux-specific gap: macOS `sandbox-exec` does not currently enforce `fsRead.deny` on credential roots in our profile (a known drift item tracked in `wiki/status.md`). Tripwire integration tests fail under `EVOLVING_E2E=1` on macOS until the profile-to-ASRT translation is fixed; users on macOS should treat the credential-deny list as best-effort until then.

**What would invalidate this:**
- ASRT abandons the experimental namespace and breaks compatibility in a way the pin can't bridge. Fork or replacement at that point; the orchestrator's contract surface (`SandboxProfile`) doesn't change.
- A class of agent tasks legitimately needs a richer policy than ASRT exposes (e.g. fine-grained per-syscall filtering). v2 candidate; the current policy surface is sufficient for v1's scope.
