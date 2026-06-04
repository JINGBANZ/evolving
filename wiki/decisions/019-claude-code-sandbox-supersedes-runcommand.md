# 019. claude-code adapter relies on Claude Code's host tools and sandbox; drops the Agent SDK

**Status:** accepted; refines [018](./018-adapters-bring-their-own-tools.md). 018's main thesis ("adapters bring their own tools; orchestrator scopes via invocation flags") stands — this ADR replaces 018's claude-code-specific exception clause (the Decision-section paragraphs covering "Tool implementations" and "Worker sandbox" for the claude-code adapter) in its entirety.

## Context

[ADR 018](./018-adapters-bring-their-own-tools.md) accepted the "adapters bring their own tools" model and applied it cleanly to Codex (`bringsTools=true`, `bringsSandbox=true`) but kept a partial exception for the claude-code adapter:

> Claude Agent SDK has no equivalent — its `permissionMode` / `canUseTool` callbacks are policy hooks, not OS isolation — so the claude-code adapter disables Claude Code's built-in `Bash` tool and continues to inject Evolving's `runCommand` via MCP, preserving the ASRT wrapping.

That premise is wrong. Per the [Claude Code sandboxing docs](https://code.claude.com/docs/en/sandboxing), the host runs an OS-level sandbox — Seatbelt on macOS, [bubblewrap](https://github.com/containers/bubblewrap) on Linux — that confines the Bash tool's subprocesses at the kernel layer. Filesystem and network policy are configured through `settings.json` under `sandbox.{filesystem, network}` ([settings docs](https://code.claude.com/docs/en/settings#sandbox-settings)) and can be passed inline via the CLI's `--settings <file-or-json>` flag or, equivalently, the Agent SDK's `Options.settings` field ([agent-sdk/typescript](https://code.claude.com/docs/en/agent-sdk/typescript)). `Options.sandbox` itself exposes only `enabled` and `failIfUnavailable` — the broader policy lives in the settings layer.

Two precision points the docs make explicit and we honor in this ADR:

- **`failIfUnavailable` defaults to `false`.** Autonomous cycles must set it to `true` explicitly so a missing dependency aborts the cycle rather than silently falling back to unsandboxed agent bash.
- **Only Bash runs through the OS sandbox.** Built-in `Read`, `Edit`, `Write`, `Glob`, and `Grep` are gated by Claude Code's permission system (in-process rule matching), not by bwrap or sandbox-exec. The `sandbox.filesystem.{allowWrite, denyWrite, allowRead, denyRead}` settings feed both surfaces — they're the policy input for file tools and the OS-policy input for Bash — so the worktree boundary is consistent, but the *enforcement mechanism* differs by tool.

For the claude-code adapter's role-scoping, that mixed model is sufficient: the agent's bash (the actual escape risk) is kernel-confined; file access is policy-gated by the same rule set that produced the bwrap profile.

Orchestrator-side ASRT ([ADR 017](./017-asrt-process-sandbox.md)) is unrelated to the agent boundary and stays in place. `runTests`, `runMetrics`, and `setup` invoke commands whose underlying code is mutated by the agent every cycle; the worktree-as-kernel-boundary guarantee for those orchestrator-spawned subprocesses still requires an OS sandbox the orchestrator owns directly. (017's Context references "the Worker's `runCommand`" alongside those spawns; that named reference is historically accurate but no longer applies after this ADR — 017 remains in force for the three orchestrator-side spawns it governs, and the Worker's bash now flows through Claude Code's host sandbox instead.)

Credential handling on the agent path now flows through Claude Code's `sandbox.filesystem.denyRead` rules — same mechanism ASRT uses for the orchestrator-side deny lists in [ADR 017](./017-asrt-process-sandbox.md). The macOS-specific gap 017 documents (Seatbelt's `fsRead.deny` enforcement against credential roots) is not known to apply to Claude Code's host sandbox; this is the kind of claim a tripwire test should cover and the implementation chunk owns adding one.

## Decision

The claude-code adapter changes shape twice:

**1. Spawn `claude` as a subprocess; drop `@anthropic-ai/claude-agent-sdk`.** The adapter invokes `claude -p --output-format=stream-json --settings='<inline json>' --input-format=stream-json` and parses the JSONL event stream — symmetric in shape with the Codex adapter. The Agent SDK's affordances we use today (`query()`, abort, message stream, result message) all have CLI equivalents (`-p`, SIGTERM, stdout JSONL, final-result event). The SDK adds no unique value once stream-parser infrastructure exists for Codex.

**2. Delegate the agent's OS isolation and tool palette to the Claude Code host.** Per-role scope is configured through inline JSON on the `--settings` flag (covering `sandbox.enabled`, `sandbox.failIfUnavailable: true`, `sandbox.filesystem.{allow,deny}{Read,Write}`, `sandbox.network.allowedDomains`, and `permissions.{allow,deny}` rules so the file-tool permission gate matches the bwrap profile). The role-to-settings mapping itself — exact allowlists, denylists, and per-role bullet structure — is specified in [`runtime.md`](../runtime.md). Built-in `Read`, `Edit`, `Write`, `Glob`, `Grep`, and `Bash` are used as-is; the bespoke `readLog` tool's job (the Retrospector's cycle-log access) becomes a path widening on `sandbox.filesystem.allowRead` plus a native `Read` call. The MCP server, the `Tool<T>[]` palette, and per-role palette assembly retire.

`@anthropic-ai/sandbox-runtime` stays in `package.json` but its only direct caller becomes `src/sandbox/manager.ts` for orchestrator-side spawns under [ADR 017](./017-asrt-process-sandbox.md).

The "how it works" details — adapter argv assembly, stream-event normalization, role-to-settings mapping — land in [`runtime.md`](../runtime.md) and [`specification.md`](../specification.md) §3 + §10 as the implementation chunks ship.

## Alternatives considered

- **Keep ADR 018's deferred plan as written** (retain `runCommand` + `path-scope` + `mutation-policy` + `truncate-command-output` as the bash bridge). Rejected: the underlying premise — that the Claude SDK lacks an OS sandbox — is false. Carrying the bridge would maintain a Tool Layer Contract whose only remaining purpose is to wrap an isolation that the host already provides.
- **Keep `@anthropic-ai/claude-agent-sdk`; only drop the orchestrator-owned tool palette.** Rejected: the SDK's value over the CLI subprocess shape is a typed message stream and a `query()` lifecycle, neither of which is unique once Codex has already established stream-parser infrastructure under ADR 018. Symmetry across adapters is worth the small migration cost.
- **Reimplement bwrap / sandbox-exec invocation directly without `@anthropic-ai/sandbox-runtime`.** Rejected: reinvents what ASRT already does at production quality (violation event channel, network ask-callback semantics, macOS `TMPDIR` handling). No win.
- **Move `runTests` / `runMetrics` invocation into the Worker phase** so they execute inside Claude Code's sandbox and the orchestrator never spawns subprocesses. Rejected for v1: breaks the baseline-metrics-before-Worker flow ([spec §5](../specification.md)) and makes the orchestrator depend on the agent to honestly report test pass/fail. Worth revisiting if a later design unifies all subprocess execution under the agent.
- **Drop `@anthropic-ai/sandbox-runtime` entirely** (also from the orchestrator path). **Deferred, not rejected.** Today the agent mutates test and metric code every cycle, and `runTests` / `runMetrics` / `setup` execute that mutated code through orchestrator-spawned subprocesses — without ASRT the worktree partition becomes lexical-only and a buggy/adversarial test can read `~/.ssh`, exfiltrate, or stomp the user's main checkout. Conditions under which this becomes worth revisiting: (a) all subprocess execution moves into the agent path, removing the orchestrator-side caller; (b) a sufficient fraction of users opt out of sandboxing already that the worktree-as-kernel-boundary guarantee is no longer something the project promises; (c) ASRT itself becomes a maintenance burden disproportionate to its remaining one-file use. None apply yet.

## Consequences

**Easier:**

- The orchestrator-owned palette exits the runtime path: `src/tool/*`, `src/agent-runtime/mcp-server.ts`, `src/agent-runtime/toolset.ts`, and `src/agent-runtime/ai-sdk-tools.ts` are no longer reached from production code. The modules survive on disk as a revert path; their unit tests remain so the per-file coverage floor holds. A follow-up cleanup chunk pairs the file deletions with `@anthropic-ai/claude-agent-sdk`'s removal from `package.json` once the new path has proven stable.
- `@anthropic-ai/claude-agent-sdk` and its transitive dependencies leave `package.json`. The claude-code adapter shrinks to argv assembly + stream parser — symmetric in shape with the Codex adapter, which is the convergence ADR 018 named.
- ADR 018's `bringsTools=true` / `bringsSandbox=true` model now applies uniformly to both shipped adapters; no exception clause to maintain.
- New CLI-style adapters that ship sandbox configuration in their argv surface plug into the same `AgentDef.configureForRole(role)` shape.

**Contract added:**

- Every adapter Options assembly for the claude-code adapter MUST set `sandbox.failIfUnavailable: true` explicitly. The Claude Code default is `false` per the [sandboxing docs](https://code.claude.com/docs/en/sandboxing); autonomous cycles cannot silently fall back to unsandboxed agent bash, so the adapter is the responsible enforcement point. A future adapter (e.g., `gemini-cli`) following this same shape inherits the same contract.

**Harder:**

- The Claude Code CLI's stream-json event taxonomy becomes load-bearing for this adapter alongside Codex's. Schema drift on either side is a runtime concern, not a tool-call concern. Mitigation: pinned CLI version, tripwire smoke tests of the kind already in place for `claude-code`'s SDK integration.
- Network policy is now per-config rather than per-tool. Workers may need explicit `network.allowedDomains` extensions for projects whose tests reach external hosts. Surfaces as an `evolving.config.json` field.
- Output truncation on the agent's bash shifts from Evolving's head+marker+spill (`truncate-command-output.ts`) to Claude Code's own truncation rules. Spec §3 updates to describe the actual current behavior.
- Cycle log violations from the agent's bash come from the Claude Code CLI's stream-json sandbox-violation events, not from Evolving's ASRT event channel. The stream parser becomes the source for those entries; the `ViolationSummary` schema unifies them with the orchestrator-side ASRT events from `runTests`/`runMetrics`/`setup`.

**Migration:**

- The `status.md` "Not yet built" entry _"Migrate the `claude-code` adapter to Claude Code's native tools"_ is replaced by the chunks that implement this ADR. The implementation plan tracks which chunks have shipped.

**What would invalidate this:**

- Claude Code's CLI removes or destabilizes inline `--settings` such that runtime-injected sandbox configuration is no longer reliable. Fall-back: write a per-run `.claude/settings.json` inside the worktree before spawn.
- Claude Code's sandbox enforcement regresses in a future version such that it can't be trusted as the sole agent-side OS boundary. Reverts to the ADR 018 deferred plan — restore `runCommand` + helpers as the bash bridge.
- A class of agent tasks legitimately needs orchestrator-side per-tool-call interception (per-call validation, custom rate limiting, per-tool audit) that Claude Code's permission rules can't cover. Reverts to per-adapter MCP injection; the same fallback ADR 018 anticipated.
