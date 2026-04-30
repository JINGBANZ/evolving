# Sandbox

The sandbox is the second of two layers that confine a cycle's blast radius. Layer one is the **worktree partition**: every cycle runs on a dedicated `evolving/<tag>` branch, with `git reset --hard` to the cycle checkpoint on `discard` / `crash` so untracked work outside the worktree survives but speculative changes inside vanish. Layer two — described on this page — is a **process sandbox** that wraps every tool spawn so the Worker's child processes can only read and write paths the cycle is allowed to touch, regardless of what the agent or its subprocesses try to do.

The two layers are independent and both load-bearing. The worktree layer protects the user's repository state from a misbehaving cycle; the process sandbox protects the user's *machine* — credentials, SSH keys, sibling repositories — from a tool spawn that escapes the cwd via symlinks, shell expansion, or a maliciously-crafted argv. Defeating one layer doesn't defeat the other.

## Implementation

The sandbox layer lives under [`src/sandbox/`](../src/sandbox/) and is built around the [Agent Sandbox Runtime](https://github.com/anthropics/agent-sandbox-runtime) (ASRT) — a cross-platform wrapper that drives `bwrap` on Linux and `sandbox-exec` on macOS from a single profile shape.

- [`src/sandbox/profile.ts`](../src/sandbox/profile.ts) — `buildSandboxProfile(inputs)` returns a `SandboxProfile` (deny / allow lists for filesystem reads, writes, exec, network) per the rules in spec §10. Pure — no I/O, no platform branching. The profile is the single source of truth that both Linux and macOS enforcement targets are derived from.
- [`src/sandbox/manager.ts`](../src/sandbox/manager.ts) — `createSandboxManager({ profile, ... })` returns a `SandboxManager` that lazy-initializes ASRT on first spawn and exposes a `spawn()` method the tool layer uses in place of raw `child_process.spawn`. Owns the macOS-specific `TMPDIR` remap so per-cycle temp files stay inside the worktree.
- [`src/sandbox/preflight.ts`](../src/sandbox/preflight.ts) — `sandboxPreflight()` confirms the host can run the sandbox before the cycle starts: `bwrap` on `PATH` for Linux, `sandbox-exec` for macOS, refusal on Windows. Failure aborts the run cleanly rather than silently spawning unsandboxed children.
- [`src/sandbox/violations.ts`](../src/sandbox/violations.ts) — `summarizeViolations(events, ctx)` collapses the ASRT event stream into the `ViolationSummary` shape spec §5 attaches to a `CycleEntry`: total count plus the top-5 ranked denied paths, with credential roots (`~/.ssh`, `~/.aws`, etc.) collapsed before ranking so a single leaky tool can't crowd the list.

## Enforcement principle

The deny / allow rules are **allowlist-by-default**: every path outside the explicit allow set is denied. The allow list is built from the cycle's worktree, the configured prompts directory, and a small set of process-level necessities (the Bun binary, the resolved `node_modules`, the user's installed git tooling). The deny list adds explicit credential roots as defense-in-depth — they would already be denied by allowlist-only enforcement, but naming them keeps the `ViolationSummary` ranking honest when ranking heuristics need a hint about which paths matter most.

The full deny / allow tables, plus the spec rev 5 path classifications, live in [spec §10](./specification.md#10-configuration-schema). Spec [§5](./specification.md#5-log-entry-schema) describes the `ViolationSummary` shape that this layer emits. An ADR will accompany the wire-up of the sandbox into the orchestrator (the cycle that connects the manager's `spawn()` to the tool layer and threads `ViolationSummary` into the cycle log).
