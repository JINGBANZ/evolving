# 015. Worktree-isolated agent operation replaces tool-level safety boundaries

**Status:** accepted

## Context

The original safety model was a four-layer config-driven design centered on a `boundaries` block in `evolving.config.json`:

- `protectedPaths` — TS-level write/delete refusal at the tool layer.
- `allowedFileExtensions` — TS-level extension whitelist for writes.
- `allowedCommands` — TS-level shell-command allowlist for `runCommand`.
- `allowDelete` — TS-level toggle for the `deleteFile` tool.

Three failure modes this surfaced in practice:

1. **The agent can sidestep TS-layer rules from a child process.** A `runCommand` invocation that spawns a script — perfectly legitimate — hands control to a subprocess that has none of the TS-level checks. The "compound command rejection" guard tried to plug this by refusing pipelines, but it broke real builds (Makefiles routinely chain commands) and a determined agent could still write a one-line script and execute it.
2. **The user maintains a config that the runtime doesn't enforce.** Users were asked to populate `protectedPaths` and `allowedFileExtensions`. A typo or a missing entry leaked the agent into the rest of the working tree. The config carried *the wrong responsibility* — security policy expressed as user-tunable preferences.
3. **The agent's `cwd` was the user's main checkout.** Even with TS-layer rules, the agent's process tree had ambient access to the rest of the working tree, the user's `.git/`, sibling projects, etc. The check-on-tool-call model is only as strong as the union of every tool's enforcement.

The redesign collapses these to two real layers, both enforced *outside* the agent's reach: a per-run `git worktree` (filesystem partitioning) and `@anthropic-ai/sandbox-runtime` (OS-level process sandbox — see [ADR 017](./017-asrt-process-sandbox.md)).

## Decision

The agent's `cwd` is `<userRepo>/.evolving/worktrees/<runId>/` — a real `git worktree` checked out on `evolving/<runId>`, with its own working directory, index, and HEAD pointing at the user's `.git/` object database. The agent has no path-level access to the user's main checkout; cycle reset semantics inside the worktree are `git reset --hard <checkpoint>` followed by `git clean -fd .`. Bare-repo plant detection (`HEAD`, `objects/`, `refs/`, `packed-refs`, `index`, `config`, etc. at the worktree root) runs at every cycle boundary so a previous cycle can't disguise the worktree as a bare repo for the next.

Every spawned subprocess — the Worker's `runCommand`, the authoritative test run, scalar metric commands, the setup command at init — flows through ASRT, which enforces filesystem and network policy at the kernel level (bwrap on Linux/WSL2, `sandbox-exec` on macOS). The TS-layer checks that survive are a thin "belt and suspenders" set: cwd-scope check on path-taking tools, `.git/` segment block on `writeFile`/`deleteFile`, token + time budgets, and the bare-repo plant scrub. Everything else moves out.

The `boundaries` config block is **deleted entirely**. `boundaries.testFilePatterns` migrates to `diff.testFilePatterns` (an unrelated field used by the diff classifier, not safety). Users no longer maintain a security-shaped config; the orchestrator picks the policy.

See [`sandbox.md`](../sandbox.md) for the two-layer model in detail and [specification.md §4](../specification.md) for the spec text.

## Alternatives considered

- **Keep `boundaries` as the canonical layer; just add OS sandboxing on top.** Rejected: leaves the config field as a load-bearing security surface that drift, typo, or user inattention can compromise. With OS sandboxing in place, the TS layer becomes redundant — keeping it doubles the maintenance burden and creates two sources of truth for what the agent can do.
- **Separate clone instead of `git worktree`.** Rejected: a clone breaks the agent's commits' lineage to the user's main `.git` (merging back requires fetch-then-merge across two object databases). `man git-clone --shared` warned against the shared-objects shortcut. Worktrees give us identical working-tree isolation while keeping a single object database — `evolving merge` is a normal local merge.
- **Docker container per cycle.** Rejected: too heavy. Container start latency adds seconds to every cycle; users have to install and configure Docker; CI matrices balloon; no path on macOS without a VM. Process-level sandboxing (ASRT) gives equivalent filesystem and network isolation at near-zero startup cost.
- **Custom seccomp / Landlock profiles.** Rejected: too brittle. ASRT already does the work for both Linux and macOS via well-tested primitives; rolling our own would land us in cross-platform territory we have no leverage in. See [ADR 017](./017-asrt-process-sandbox.md) for the package choice.

## Consequences

**Easier:**
- The agent has no path-level access outside its worktree even for legitimate `runCommand` invocations. A Makefile that does `cp $HOME/.aws/credentials .` is sandbox-blocked; the violation surfaces in the cycle log and via `evolving sandbox-violations` (see [architecture.md §9](../architecture.md#9-cli-interface--onboarding)). Users hit this once, see why, adjust.
- `evolving.config.json` shrinks. The user's mental model is "set a goal, pick a runtime, the orchestrator handles isolation."
- Tests asserting allowlist or protected-path behavior are deleted; tests asserting `runCommand` compound rejection are deleted. The TS-layer surface is small and easy to test.

**Harder:**
- ASRT is required on the host. `init` preflights the platform-specific dependency (`bwrap` on Linux + `unprivileged_userns_clone=1`, `sandbox-exec` on macOS) and exits with a clear install hint when missing. Windows-native is not supported in v1; users must use WSL2.
- Sandbox bypasses are real (Codex CLI hit GHSA-w5fx-fh39-j5rw at v0.38.0). The model is defense-in-depth, not perfect; the residual risk surface is documented in [sandbox.md](../sandbox.md).

**What would invalidate this:**
- A class of agent tasks legitimately needs filesystem access outside the worktree (e.g., a monorepo where reading sibling packages is required for the build). v2 candidate: user-tunable allow-list for additional read paths under `runtime.fsRead.allow`. Until then, the policy is "the worktree is the world."
