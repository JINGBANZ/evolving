# 006. Runtime adapter disables Claude Code built-in tools; exposes the spec's toolset via an in-process MCP server

**Status:** superseded by [018](./018-adapters-bring-their-own-tools.md)

> See [runtime.md](../runtime.md) for what the runtime does and how it works. This ADR records why we picked that shape over the alternatives.

## Context

The v1 backend for `AgentRuntime` ([specification.md §2](../specification.md#2-agent-runtime-interface)) shells out to the Claude Code CLI. Claude Code ships built-in tools — `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, `Agent` — whose behavior conflicts with the Tool Layer Contract in [specification.md §3](../specification.md#3-tool-permissions-per-agent) in several load-bearing places:

- **Bash** truncates output at ~30k characters and discards the tail. §3's `runCommand` requires head + marker + spill-to-temp-file so the agent can re-read the tail when it matters. §3 explicitly forbids blind head+tail truncation.
- **Bash** spawns outside the per-cycle [`SandboxManager`](../sandbox.md), which is where filesystem and network policy is enforced (bwrap on Linux/WSL2, sandbox-exec on macOS). §3 requires every spawn to flow through ASRT so the worktree partition + credential-deny set apply uniformly.
- **Grep** / **Glob** surface no `wasTruncated` signal. §3's `searchFiles` / `listFiles` require it so the agent can refine a query when truncated.
- **Read** applies a 2000-line default cap and surfaces no signal about it. §3's `readFile` pages explicitly: every response includes a `lines X-Y of Z` header so any truncation is addressable — a default `limit` is allowed for ergonomics, but the agent always knows whether it reached EOF.
- **Edit** / **Write** can be restricted by `permissions.deny`, but `cat > file` inside Bash bypasses those rules. §10 layer-1 framework-disallowed invariants need to live inside the tool body itself, not in editable config.

The contract also requires a uniform `ToolResult { data, isError }` shape, Zod input validation with structured error returns, and a `maxResultSizeChars` hard backstop — none of which Claude Code's built-ins expose.

## Decision

The `claude-code` backend disables every Claude Code built-in tool and exposes the spec's toolset through an in-process MCP server. Each phase runs as a fresh Claude Code subprocess.

## Alternatives considered

- **Use Claude Code's built-ins as-is and relax the spec.** Rejected: the Tool Layer Contract is load-bearing for safety — spill-to-file guards against mid-diff truncation; exact-match + compound rejection guards against shell injection; framework-disallowed writes guard `.git/`. Softening those to match Claude Code's defaults weakens the system.
- **Layer `permissions.deny` rules to approximate the spec without disabling built-ins.** Rejected: Bash spawns outside ASRT, so `cat > file` / `cp` / `mv` bypass the OS-level worktree partition and credential-deny set entirely. The approximation leaks at exactly the places the invariants matter most.
- **Reuse one long-lived Claude Code session across all three phases, via subagent dispatch with per-subagent `tools` palettes.** Saves per-cycle boot overhead (community reports ~50k tokens per subprocess boot). Couples the phases' invariants — tool palettes, system prompts, permissions — through Claude Code's subagent model instead of through explicit `AgentRuntime.run()` arguments, so the orchestrator can no longer specify a phase entirely at its call site. Deferred as an internal optimization of the `claude-code` adapter; revisit if subscription rate limits or observed token economics force it.

## Consequences

**Easier:**
- [Specification.md §3](../specification.md#3-tool-permissions-per-agent)'s Tool Layer Contract holds exactly as written. No spec amendment.
- `src/tool/` is the only surface agents touch — uniform `ToolResult`, Zod inputs, per-tool size strategy, §10 layer-1 invariants inside the tool bodies.
- Each phase's inputs are fully specified at the `AgentRuntime.run()` call site. No hidden cross-phase state.

**Harder:**
- Every cycle pays three Claude Code subprocess boots. Tokens spent on boot overhead count against `safety.maxTokensPerCycle` and against Claude subscription rate limits.
- The runtime must hold the line that the SDK's `tools: []` empty-base-set is the only way Claude Code built-ins are loaded. New SDK option shapes that bypass this layer (subagent palettes via `agents`, preset overrides) would silently re-open them. See the *Maintenance invariants* section in [runtime.md](../runtime.md).

**What would invalidate this:**
- If a new SDK option silently re-enables Claude Code built-ins without going through `tools` and the runtime can't reliably block it, Claude Code stops being usable as a harness — the right move is to drop the CLI path entirely and run the loop on bare Anthropic SDK.
- If per-cycle boot overhead is measured at a level that prevents practical autonomous runs on a Claude subscription, migrate to reusing one Claude Code session per cycle with subagent dispatch. The change is internal to the adapter.
