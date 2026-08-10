# Sandbox

The sandbox is the second of two layers that confine a cycle's blast radius. Layer one is the **per-run worktree**: every run lives on a dedicated `evolving/<runId>` branch checked out at `<userRepo>/.evolving/worktrees/<runId>/`, with `git reset --hard <checkpoint>` + `git clean -fd .` inside the worktree on any `discard` (a Gatekeeper verdict or a failure-origin discard) so untracked work outside the worktree survives but speculative changes inside vanish. Layer two — described on this page — is a **process sandbox** that wraps every spawned subprocess so the agent's child processes can only read and write paths the cycle is allowed to touch, regardless of what the agent or its subprocesses try to do.

The two layers are independent and both load-bearing. The threat model is **not** a hostile user or an untrusted repository — evolving runs against a repo its own user owns. It is that the **Worker rewrites that repo every cycle, unattended, and the orchestrator executes the freshly-written code before any human (or the Gatekeeper) has reviewed it.** The `testing.command`, `setup.command`, and metric commands are fixed strings the user configured, but what they execute — the Makefile, the test files, the source under test, freshly-installed dependencies — is agent-authored and changes every cycle. "It's just my own test command" stops being true the moment the Worker has edited what that command runs.

Given that, the two layers confine different things. The worktree layer keeps the Worker's writes from persisting into the user's real checkout when a cycle is discarded (including on a failure). The process sandbox confines what that agent-authored code can do *at the instant the orchestrator runs it*: it cannot escape the worktree, rewrite the user's `.git/` config or hooks, or reach sibling repositories — regardless of symlinks, shell expansion, or a crafted argv. This is the load-bearing reason the orchestrator's own spawns are sandboxed and not just the agent's: a Makefile the Worker wrote would otherwise run unconfined by being executed by the orchestrator rather than the agent (see [Scope of ASRT enforcement](#scope-of-asrt-enforcement)). Denying reads of credential files (`~/.ssh`, `~/.aws`) is the weaker, defense-in-depth slice of the same layer — it matters only if agent-authored code or a compromised dependency tries to exfiltrate in the unattended loop, where no human is watching each run. Defeating one layer doesn't defeat the other.

The model is documented in [decisions/015](./decisions/015-worktree-sandbox-architecture.md) (boundaries collapse), [decisions/016](./decisions/016-random-suffixed-runs.md) (worktree per run), and [decisions/017](./decisions/017-asrt-process-sandbox.md) (ASRT as the OS-level enforcement layer).

## Two-layer model at a glance

| Layer | Mechanism | Enforcement | What it stops |
|------|-----------|-------------|---------------|
| **1 — Worktree partition** | `git worktree add -B evolving/<runId>` per run; agent's `cwd` is the worktree root | filesystem layout + `git reset --hard` on cycle resolve | Agent commits / mutations bleeding into the user's main checkout. Cross-run interference (each run has its own index, HEAD, working tree). |
| **2 — Process sandbox (ASRT)** | `bwrap` on Linux/WSL2, `sandbox-exec` on macOS — driven from a shared `SandboxProfile` | OS kernel | Path-level access outside the worktree (sibling repos, `$HOME` files, system config). Credential reads. Network exfiltration (when `network: "deny"`). Env-var leakage of secrets. |

Bare-repo plant detection is a small additional cycle-boundary check (filesystem-layer, not sandbox): `HEAD`, `objects`, `refs`, `packed-refs`, `index`, `config`, `description`, `info`, `branches`, `hooks` at the worktree root are refused, the `.git` pointer file is verified to point at `<userRepo>/.git/worktrees/<runId>`, and top-level symlinks must resolve inside the worktree. See [`src/git/worktree.ts`](../src/git/worktree.ts) `scrubBareRepoPlants` and the cycle preflight phase in [specification.md §6](./specification.md).

**Phase-serialization invariant.** Each agent phase (Scout, Worker, Gatekeeper) runs in its own sandbox process tree and the orchestrator awaits process termination (or kills on timeout) before transitioning to the next phase. **No agent process is alive during an orchestrator-side git invocation or scrub.** This is what makes the scrub-then-git pattern race-free: an agent that could run concurrently with `runCycle`'s git calls could plant after a scrub but before the git command. The invariant is enforced by `runCycle`'s `await` chain — agent runtimes that don't terminate within their wall-clock budget are SIGTERM'd, then SIGKILL'd, before the orchestrator continues.

## Per-platform install

ASRT (`@anthropic-ai/sandbox-runtime`) is a regular npm dependency — no separate install. Evolving also pins `@vscode/ripgrep`, whose optional dependencies install the native binary for the current OS and CPU. [`src/sandbox/manager.ts`](../src/sandbox/manager.ts) passes that binary's absolute path as ASRT's `ripgrep.command`, so ASRT never depends on a system-wide `rg` or the user's `PATH`. ASRT uses it on Linux to discover mandatory deny paths under writable trees and checks for it on macOS even though Seatbelt can express the deny globs directly. The scan is based on filesystem names and patterns rather than any programming language, so it applies identically to every target-project ecosystem.

The remaining platform-native sandbox executable must be present on the host. `evolving init` runs a preflight check and exits with a clear hint if that requirement isn't met.

| Platform | Required binary | Additional check | Install hint |
|----------|----------------|------------------|--------------|
| **Linux (incl. WSL2)** | `bwrap` (bubblewrap) on `PATH` | `unprivileged_userns_clone` flag, then a functional probe that builds and enters a real minimal sandbox | `apt install bubblewrap` / `dnf install bubblewrap`. The kernel flag is enabled on most consumer distros; corp distros may disable it — ask sysadmin. |
| **macOS** | `sandbox-exec` (built in) | none | Built into macOS; no install. |
| **Windows native** | unsupported in v1 | — | Use WSL2. |

Preflight is implemented in [`src/sandbox/preflight.ts`](../src/sandbox/preflight.ts) and runs as the first step of `evolving init` — see [specification.md §11](./specification.md) for the init phase order. The static checks (binary present, `unprivileged_userns_clone`) are proxies that can't see policy-layer restrictions, so on Linux they're backed by a **functional probe** ([`src/sandbox/verify-spawn.ts`](../src/sandbox/verify-spawn.ts)) that runs `true` through the real ASRT/bwrap path and refuses with a pointer to the section below if it can't. The probe is the authoritative signal; the static reads only decide which fix to suggest. It initializes ASRT and resets it, so it's a one-shot startup cost rather than a flag read.

### Ubuntu 24.04+: AppArmor user-namespace restriction

Ubuntu 23.10+ enables `kernel.apparmor_restrict_unprivileged_userns=1` by default. It permits `unshare(CLONE_NEWUSER)` but **strips capabilities** from the resulting namespace — which breaks bwrap, because both bwrap and ASRT's seccomp layer need a *capability-bearing, nestable* user namespace. A cycle would otherwise fail at spawn with `apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN)`. The `init` preflight catches this up front via its functional probe (above) and refuses with a hint pointing here, so the failure surfaces at `init` rather than mid-cycle.

Two ways to satisfy it, trading breadth of relaxation against setup cost:

**A. Global toggle — simplest; for throwaway / CI hosts.**

```
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Lifts the restriction for *every* binary on the host. This is what [CI](../.github/workflows/ci.yml) does, because each runner is a disposable VM. Avoid it on a shared or long-lived machine — it reopens the unprivileged-userns local-privilege-escalation surface system-wide.

**B. Per-binary AppArmor profile — recommended for persistent dev machines.**

Keep the global restriction on and grant the userns capability to `bwrap` alone. Ubuntu's stock `bwrap-userns-restrict` profile also claims `profile bwrap` and strips child capabilities (exactly the part that breaks ASRT's nested userns), so disable it first, then install a permissive bwrap-scoped profile:

```
# disable Ubuntu's child-cap-stripping profile (reversible; file not deleted)
sudo mkdir -p /etc/apparmor.d/disable
sudo ln -sf /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict

# grant userns to /usr/bin/bwrap only
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Now every other binary and every direct `unshare()` stays blocked; only bwrap can create the capability-bearing namespace the sandbox needs. Reverse with `sudo rm /etc/apparmor.d/bwrap /etc/apparmor.d/disable/bwrap-userns-restrict && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`. The residual exposure is narrow but real — bwrap becomes a userns lever for any local user — so option B is still a relaxation, just one scoped to a single binary instead of the whole host.

A user-namespace-free engine such as Landlock would sidestep this restriction entirely, but is rejected on cross-platform grounds — see [decisions/017](./decisions/017-asrt-process-sandbox.md).

## Filesystem policy

The profile is built by [`src/sandbox/profile.ts`](../src/sandbox/profile.ts) (`buildSandboxProfile(inputs) → SandboxProfile`) — a pure function that takes the user repo root, the worktree root, the run id, the per-run sandbox `$HOME` and `$TMPDIR` paths, the network policy, the env passthrough list, and the user's `$HOME`, and produces the deny / allow lists below. No I/O, no platform branching; the profile is the single source of truth that both Linux and macOS enforcement targets are derived from.

### Filesystem read

The model is **default-allow with deny carve-outs**: the agent reads everything required for binaries to run (`/usr/bin`, `/lib`, `/etc/resolv.conf`, the user's repo, the worktree) without an explicit allow list, and the deny list excises credential subtrees from that default. ASRT's `allowRead` is reserved for re-allowing within a denied region — it is intentionally empty here, since nothing the agent legitimately reads sits inside the credential roots. (A broad re-allow like `/` would be a security regression on macOS Seatbelt, which uses last-match-wins ordering and would un-do every deny — the unit test in `tests/unit/sandbox/profile.test.ts` ("fsRead.allow contains no ancestor of any deny entry") guards against that mistake.)

**Read-write** (separate from this section — see Filesystem write):
- `<worktreeRoot>` (the agent's `cwd`) and `<userRepo>/.evolving/runs/<runId>/sandbox-home/` (the rewritten `$HOME`).

**Read-deny** (under `<userHome>`):
- `~/.ssh/`
- `~/.aws/`
- `~/.config/gh/`
- `~/.netrc`
- `~/.gitconfig`
- `~/.npmrc`
- `~/.docker/config.json`

Symlink canonicalization (S-R4-5) is enforced by the underlying sandbox: bwrap operates on bind mounts (the kernel resolves the symlink to the canonical inode before the access check), and Seatbelt's `(deny file-read* (subpath ...))` matches against the canonical path. A symlink inside the worktree pointing at a denied target is therefore denied at the target, not at the symlink — verified by the integration tripwire `tests/integration/sandbox/sandbox-spawn.test.ts` ("symlink canonicalization (S-R4-5)").

### Filesystem write

**Allow:**
- `<worktreeRoot>` — the agent's working tree.
- `<userRepo>/.evolving/runs/<runId>/sandbox-home/` — rewritten `$HOME`. Lives in the per-run state dir, not inside the worktree, so toolchain caches written via `$HOME` (e.g. `~/.bun/`, `~/.cache/`) never appear in the worktree's `git status`.
- `<userRepo>/.evolving/runs/<runId>/sandbox-tmp/` — rewritten `$TMPDIR` (see Environment).
- `<userRepo>/.git/objects/` — so commits the agent makes inside the worktree can write objects to the shared object database.
- `<userRepo>/.git/refs/heads/evolving/<runId>` — the run's branch ref, pre-created at `git worktree add` time as a loose ref (S-R4-1) so the bind matches a real file rather than a `packed-refs` entry.
- `<userRepo>/.git/refs/stash` and `<userRepo>/.git/logs/refs/stash` — covers the case where a tool stashes during cycle work (S-R4-4).
- A precise enumeration of per-worktree state files under `<userRepo>/.git/worktrees/<runId>/`: `HEAD`, `index`, `ORIG_HEAD`, `FETCH_HEAD`, `MERGE_HEAD`, `MERGE_MSG`, `COMMIT_EDITMSG`, `logs`. Anything else under that dir (in particular `config.worktree`, `commondir`, `gitdir`) is read-only by default — see B-R4-1.

**Deny:**
- `<userRepo>/.git/config` — so the agent can't add a remote, hijack credential helpers, or change `core.*` knobs.
- `<userRepo>/.git/hooks/` — so the agent can't install a malicious post-checkout / pre-push hook.
- `<userRepo>/.git/info/`, `<userRepo>/.git/packed-refs`, `<userRepo>/.git/refs/heads/*` (except `evolving/<runId>`), `<userRepo>/.git/refs/tags/`, `<userRepo>/.git/refs/remotes/` — so the agent can't rewrite other branches, smuggle a tag, or fabricate a remote ref.
- `<worktreeRoot>/.git` (the pointer file) — so the agent can't rewire the worktree's gitdir.
- `<userRepo>/.git/worktrees/<runId>/{config.worktree, commondir, gitdir}` — explicit re-deny under the per-worktree allow set.

Implementation: read-only bind-mounts on Linux (kernel-level, symlink-race resistant); canonicalized-subpath deny rules on macOS.

> **ASRT universal git denies.** ASRT applies two mandatory write-deny rules to every confined process: `**/.git/hooks/**` (always) and `**/.git/config` (unless `filesystem.allowGitConfig: true`). They're intended as default-safe guards for the cwd's `.git`, but as universal globs they also block legitimate `git init` calls in `$TMPDIR` — the project's test suite, for example, creates temporary git repos under `sandbox-tmp`, and `git init` both writes the new repo's `.git/config` and copies hook samples into `.git/hooks/`. Evolving sets `allowGitConfig: true` so the `.git/config` glob is dropped (the targeted denies above still protect the user repo's `.git/config` and the whole worktree `.git` subtree); for `.git/hooks`, project test helpers pass `git init --template=` to skip the hook-sample copy. See [decisions/021](./decisions/021-allow-git-config-relax-asrt-default.md) for why the relaxation is safe in evolving's profile.

> **`SANDBOX_RUNTIME=1` is set on every confined child process.** ASRT injects this env var via its `generateProxyEnvVars` helper so subprocesses can detect they're running inside the sandbox. Project tests that internally instantiate a real `SandboxManager` (the `tests/e2e/cli/run.test.ts` and `tests/e2e/orchestrator/run-cycle.test.ts` suites) use `describe.skipIf(process.env.SANDBOX_RUNTIME === "1")` to skip themselves — recursive `sandbox-exec` invocation does not work on macOS, so they can only run on the host (where outer confinement is absent). If a future ASRT release renames or removes the variable, those `skipIf` conditions silently evaluate to `false`, the tests attempt to nest and fail loudly under `evolving run`, and the fix is a one-place rename in `tests/e2e/cli/run.test.ts` + `tests/e2e/orchestrator/run-cycle.test.ts`.

## Network

`runtime.network` in `.evolving/config.json` is `"allow"` (default) or `"deny"`. v2 will support per-host allow / deny lists.

- **`"allow"`** — the agent's process tree has unrestricted network access. Required for `npm install`, `pip install`, `cargo fetch` and similar in setup or test phases. ASRT routes outbound connections via an always-allow `SandboxAskCallback` (the static `allowedDomains` array is empty because there's no schema-valid wildcard) and receives `allowLocalBinding: true`, so sandboxed tests and development tools can bind ephemeral local ports.
- **`"deny"`** — Linux: `--unshare-net` closes the network namespace and abstract Unix sockets along with it. macOS: the sandbox-exec profile denies network access, including local port binding. Use this for projects that don't need network during cycles.

> **Residual risk when `network: "allow"`:** Linux abstract-namespace Unix sockets aren't closed by filesystem rules (they live in a separate namespace). With `network: "allow"`, an agent could in principle reach a localhost service exposed via an abstract socket (e.g. an SSH agent at `@/tmp/.X11-unix/...`-style addresses). Users running evolving in environments with sensitive abstract-socket services should use `network: "deny"`.

## Environment

`$HOME` is rewritten to `<userRepo>/.evolving/runs/<runId>/sandbox-home/` — a fresh empty directory created at `evolving init` time, before the first sandboxed spawn. The agent's child processes see an empty home, so configuration discovery (`~/.config/...`, `~/.cache/...`) lands in the per-run state dir, not the user's real home. The directory lives alongside the rest of per-run state (lock, log.jsonl, last-install, violations) — outside the worktree by design, so toolchain caches written via `$HOME` never appear in the worktree's `git status`. See [decisions/020](./decisions/020-sandbox-home-tmp-outside-worktree.md) for the rationale.

Env isolation is **allowlist-by-default**: the sandboxed child starts from an empty environment and receives only an explicit set of managed keys, never the orchestrator's inherited `process.env` (`filterEnv` in [`src/sandbox/manager.ts`](../src/sandbox/manager.ts)). The managed keys are `PATH`, `LANG`, `TERM`, the rewritten `HOME` (above), and every present `LC_*` locale variable. `TMPDIR` is also set to `<userRepo>/.evolving/runs/<runId>/sandbox-tmp/` (pre-created at init) so toolchains that consult `$TMPDIR` keep their temp files in the per-run state dir. This rewrite is unconditional across supported platforms: macOS always sets `TMPDIR` itself, and on Linux the orchestrator may inherit one from its parent (e.g. a Claude Code session, where ASRT injects `/tmp/claude` into the wrapped command) — both point outside the sandbox mount, so the manager overrides `TMPDIR` and `CLAUDE_TMPDIR` to the sandbox-tmp before spawning. Both `sandbox-home` and `sandbox-tmp` are in the filesystem write-allow set above.

Because nothing is inherited, **no secret reaches the sandbox unless it is named** — credential-bearing variables (`AWS_*`, `*_TOKEN`, `GITHUB_TOKEN`, an API key, or any custom `MY_APP_SECRET`) are dropped by construction, with no pattern list to maintain or outrun. This is strictly stronger than scrubbing a denylist of secret-looking names, which fails open for any variable it didn't anticipate.

Users opt specific variables back in via `runtime.env.passthrough: ["FOO_BAR", ...]`. Passthrough cannot clobber a managed key (e.g. listing `HOME` can't un-do the `$HOME` rewrite). The orchestrator's own credentials (e.g. the runtime backend's API key) flow to the orchestrator process from the user's shell; the orchestrator never passes them into the sandbox env.

## Process / IPC / resources

What ASRT covers vs. what we accept as residual risk:

- **PID namespace.** Linux: `--unshare-pid --new-session` — the agent's processes can't see or signal processes outside the sandbox tree. macOS: `process-info*` denied for non-self PIDs.
- **IPC namespace.** Linux: `--unshare-ipc` denies SysV IPC and POSIX message queues. macOS: `ipc-posix-shm*` denied for non-allowlist resources.
- **Abstract Unix sockets** (Linux): closed by `--unshare-net` when `network: "deny"`; reachable when `network: "allow"` (residual risk above).
- **ptrace.** Not blocked by default on either platform. Within the sandbox PID namespace, an agent can `ptrace` its own children — fine, this is just the agent debugging its own subprocess. PID namespace isolation prevents agent → orchestrator ptrace.
- **rlimits** (CPU, memory, fds). Not enforced by ASRT. v2 candidate. The per-phase wall-clock timeout is the only resource cap today; an agent fork-bombing or memory-exhausting itself takes down its own sandbox tree but not the orchestrator (separate process).
- **Capabilities** (Linux). bwrap drops all capabilities except those needed for user-namespace operation; the agent has no `CAP_*` privileges.

## Violation surfacing

> **Platform note:** ASRT only generates `SandboxViolationEvent`s on **macOS**, via `startMacOSSandboxLogMonitor` parsing the system sandbox log. On Linux, bwrap enforces filesystem deny by mounting tmpfs / `/dev/null` over denied paths — the kernel returns `ENOENT` / `EACCES` to the syscall, but ASRT records no event. `getViolations()` therefore always returns `[]` on Linux, and `CycleEntry.violations` will always be `undefined` there even when the agent attempted denied access. The deny still **fires** (the agent can't read the file); we just don't surface it as an observability artifact. The downstream reader (`evolving history`) handles the empty state gracefully.

Every blocked operation generates a `SandboxViolationEvent` from ASRT (`{ line, command?, encodedCommand?, timestamp }`). The orchestrator collects events for the cycle and runs them through [`src/sandbox/violations.ts`](../src/sandbox/violations.ts) (`summarizeViolations(events, ctx) → ViolationSummary`):

- Paths under the user's `$HOME` are rewritten to `~/<rel>`.
- Paths matching `~/.ssh/`, `~/.aws/`, `~/.config/gh/` collapse to the credential root so sibling filenames don't leak into the log.
- Counts are tallied; the top 5 by count appear in `topDeniedPaths`, with `total` showing the full count.

The summary attaches to the cycle's `CycleEntry.violations` field. One consumer:

1. **`evolving history`** renders an extra column when any cycle in the window has violations: `<total>: <top denied path>` per row.

The raw per-cycle event log persists at `.evolving/runs/<runId>/violations/<cycle>.jsonl` for anyone who needs to inspect the full records directly.

## Scope of ASRT enforcement

ASRT wraps every **orchestrator-side** spawn — the test runner, metric runners, the setup command at init — via the per-run `SandboxManager`. These are processes Evolving itself launches; the sandbox config (worktree as the sole writable region; credential roots, `<userRepo>/.git/`, and out-of-tree paths denied; network gated by `runtime.network`) applies uniformly.

The **agent's own subprocess** is sandboxed by its host adapter rather than by ASRT. The `claude-code` adapter scopes Claude Code's host sandbox (Seatbelt on macOS, bubblewrap on Linux) via inline `sandbox.{enabled, failIfUnavailable, filesystem, network}` JSON passed to `claude --settings` per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md); the `codex` adapter relies on Codex's own sandbox flag (`--sandbox=read-only|workspace-write`) per [ADR 018](./decisions/018-adapters-bring-their-own-tools.md). Both layers express the same intent (worktree-writable, credential-denied, network-gated) through the host's enforcement primitive, so the violation surface is consistent across backends even though the in-kernel mechanism differs from ASRT.

## Risks the model accepts

- **`git push` to a remote the agent configures itself.** When `network: "allow"`, an agent could in principle add a remote and push. Mitigated by: no remote configured by default; `<userRepo>/.git/config` is deny-write (closes hijacking the user's existing remote); `config.worktree` is deny-write (closes `git config --worktree remote.origin.url`); under the env allowlist, no credentials are reachable for an authenticated push. With `network: "deny"`, push is impossible.
- **Tampered-HEAD self-DOS** (N-R4-3). The agent can rewrite `<userRepo>/.git/worktrees/<runId>/HEAD` (it's read-write in the allow-set) to `ref: refs/heads/main`. The next agent commit attempts to update `refs/heads/main`, which is read-only-bound, so the commit fails. Self-DOS only — no escalation past the sandbox boundary. Surfaces as a failure-origin discard with `phase: "worker"` (`code: "runtime_error"`) and a tool-error about ref permissions; the next cycle's `git reset --hard <checkpoint>` rewrites HEAD back.
- **ASRT pre-1.0 stability.** Currently `0.0.49` under the `anthropic-experimental` namespace. We pin to a specific version, manually audit upgrade diffs, and hold our own Zod schema for the policy we feed in (so a breaking config change surfaces as a Zod error at our build time, not a silent runtime escape). Same package Claude Code ships in production; volatility is bounded. See [decisions/017](./decisions/017-asrt-process-sandbox.md).
- **Sandbox bypasses are real.** Codex CLI hit GHSA-w5fx-fh39-j5rw at v0.38.0 — a real sandbox-bypass CVE. Sandboxes are defense-in-depth, not perfect.
- **Linux corp distros disable unprivileged user namespaces.** Preflight refuses with a clear message; no silent fallback.

## Cross-references

- Cycle-lifecycle integration: [specification.md §6](./specification.md) — preflight, setup-staleness, cycle reset semantics.
- Log entry surface: [specification.md §5](./specification.md) — `ViolationSummary` schema, discard `code` taxonomy ([decisions/014](./decisions/014-typed-crash-reason.md), [decisions/032](./decisions/032-merge-crash-into-discard.md)).
- Configuration: [specification.md §10](./specification.md) — `runtime.network`, `runtime.env.passthrough`.
- The boundaries collapse: [decisions/015](./decisions/015-worktree-sandbox-architecture.md) — why TS-layer `boundaries` is gone.
- Run identification: [decisions/016](./decisions/016-random-suffixed-runs.md) — `runId` keys all on-disk paths and branch names.
- ASRT package choice: [decisions/017](./decisions/017-asrt-process-sandbox.md) — alternatives (custom seccomp, Docker), pinned-version posture.
