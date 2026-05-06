# 018. Agent adapters bring their own tools; orchestrator scopes via invocation flags

**Status:** accepted; supersedes [006](./006-runtime-adapter.md) and [013](./013-ai-sdk-runtime.md).

## Context

[ADR 006](./006-runtime-adapter.md) and [ADR 013](./013-ai-sdk-runtime.md) together established the v1 runtime model: the orchestrator owns a `Tool<T>[]` palette (`src/tool/*`), filters it per role (`scout: [readFile, ...]`, `worker: [..., runCommand]`, etc.), and injects it into the agent through an adapter — an in-process MCP server for `claude-cli`, an AI-SDK `ToolSet` for `ai-sdk`. ADR 006 disabled Claude Code's built-in tools because they conflicted with the spec's Tool Layer Contract (truncation strategies, ASRT-routed spawns, structured `ToolResult`). ADR 013 chose AI SDK in-process specifically to preserve that same palette across providers.

Two things have shifted since.

First, [ADR 015](./015-worktree-sandbox-architecture.md) and [ADR 017](./017-asrt-process-sandbox.md) moved the agent's safety boundary from the tool layer to the worktree partition + ASRT process sandbox. The "TS-layer checks that survive" — cwd-scope and `.git/` segment block on path-bearing tools — were already framed in ADR 015 as "thin belt-and-suspenders," not the primary gate. The Tool Layer Contract's load-bearing guarantees in ADR 006 (no out-of-worktree access, no ambient credential reads) are now produced by the sandbox, not the tools.

Second, mature standalone coding agents — Codex CLI in particular — now ship sandbox + tool capabilities that match or exceed what `src/tool/*` provides:

- Codex `--sandbox={read-only,workspace-write}` is enforced by Seatbelt on macOS and Landlock on Linux at the OS level, the same kernel primitives ASRT wraps. Worker scope (writes inside the worktree only) and Scout/Gatekeeper scope (read-only) map 1:1 onto these flags.
- Codex `--output-schema` validates the agent's final message against a JSON Schema server-side, displacing the spec §1 "schema-parse + one retry" pattern with a stronger guarantee.
- Codex's stream-json / json-event-stream output is structured-captured per [runtime-backend-survey.md](../runtime-backend-survey.md).

The rejected alternative in ADR 013 — *"Replace `src/tool/` with `vercel-labs/bash-tool` instead of adapting Evolving's existing tools"* — explicitly named "this can be done independently after the AI SDK adapter is proven." That follow-on now applies more broadly: the AI SDK adapter (`ai-sdk`) is the only backend that *needs* the orchestrator-owned palette; every other credible adapter brings its own tools.

A separate signal: open-design.ai's adapter registry (15 CLIs in one `AGENT_DEFS` table, `streamFormat` discriminated union, six per-format parsers, no orchestrator-owned tool palette) demonstrates the pattern at scale on the same problem shape. Apache-2.0; references: `apps/daemon/src/agents.ts`, `apps/daemon/src/server.ts:3849-3895`.

## Decision

The orchestrator **stops materializing a tool palette per role**. Each adapter declares whether it brings its own tools and how it accepts role scope:

```ts
interface AgentDef {
  id: "claude-cli" | "codex" | ...
  bringsTools: true              // every supported adapter brings tools
  bringsSandbox: boolean         // true for Codex (Seatbelt/Landlock), Claude SDK
                                 // (additionalDirectories + own bash policy)
  configureForRole(role): {       // role → invocation flags, not role → palette
    sandbox: "read-only" | "workspace-write"
    cwd: string
    additionalReadPaths?: string[] // e.g., the cycle log for Retrospector
    ...adapter-specific
  }
  streamFormat: "claude-stream-json" | "codex-json-events" | ...
  parseStream(stream): NormalizedEvent[]  // common envelope
}
```

Concrete consequences for each piece of the current contract:

- **Role permissions** (spec §3): "the role determines invocation flags" replaces "the role determines the palette." Scout/Gatekeeper run with the adapter's read-only mode; Worker with its writable-worktree mode; Retrospector with read-only plus an additional read path for the cycle log it must inspect.
- **Worker sandbox**: the adapter's own OS-level sandbox (Codex Seatbelt/Landlock; Claude Code's bash policy + `additionalDirectories` scope) replaces ASRT-routed `runCommand`. ASRT remains the gate for *orchestrator-side* spawns — `runTests`, `runMetrics`, `setup` — which never go through the adapter.
- **Tool implementations** (`src/tool/*`): deleted as the final step. Each tool's contract is provided by the adapter's own toolset.
- **Tool Layer Contract** (spec §3 — truncation strategies, structured `ToolResult`, hard backstop): retired. Each adapter handles its own output shaping; the orchestrator consumes the normalized event envelope from the stream parser.
- **Cycle log violations**: ASRT violations (orchestrator-side spawns) continue to populate `ViolationSummary` as today. Adapter-side violations come through the adapter's stream parser when present (Codex emits them; Claude Code SDK does not natively).
- **Retrospector log access**: the orchestrator passes the log path as input and configures the adapter to grant a read-only widening for that path. The agent reads the log with its own tools, instead of via a bespoke `readLog` tool.
- **`ai-sdk` backend**: dropped. AI SDK ships only tool *schemas* for some providers, not executors — keeping it would require keeping a slimmed-down `src/tool/*` purely to back the schemas, defeating the simplification. The user-facing replacement for "BYOK against any provider" is to add a `bringsTools: true` adapter for an OpenAI-compatible CLI when a credible one ships, or to lean on Codex's own `--oss` / OpenAI-compatible provider routing.

The migration is staged across four chunks per ADR 018's implementation plan (extract `AgentDef`, port `claude-cli`; add Codex; drop `ai-sdk` + `src/tool/`); each chunk lands its spec sync atomically with the code so the wiki never describes a state the code doesn't implement.

The "how it works" details — the `AgentDef` interface, per-format stream parsers, the role-to-invocation-flag mapping per adapter, the normalized event envelope — belong in `runtime.md` and `specification.md` §2/§3 and land in those pages as the implementation chunks ship.

## Alternatives considered

- **Keep ADR 006/013 model; just add a Codex adapter alongside.** Doable, but doubles the surface: `src/tool/*` continues to be maintained for AI SDK and Claude SDK, while Codex brings its own; the role-scope model has to support both "filter palette" and "configure flags." The simplification this ADR captures comes precisely from picking one model and committing.
- **Open-design.ai-style 12-adapter spread (Cursor, Copilot, Gemini, OpenCode, Devin, Hermes, Kiro, …).** That breadth makes sense for a tool whose UX is "user picks their favorite engine"; Evolving's roles are pipeline-internal. Two adapters (Claude SDK, Codex) is the right v1 surface.
- **Open-design.ai-style HTTP proxy for OpenAI-compatible BYOK.** Orthogonal — that proxy exists because their daemon serves a browser; Evolving runs in-process and doesn't need the SSE translation layer. If we ever want a no-CLI BYOK story, the AI SDK's `@ai-sdk/openai-compatible` provider gives it directly without a proxy hop.
- **Replace `src/tool/*` with `vercel-labs/bash-tool` instead of dropping it entirely** (the deferred option from ADR 013). Smaller change, but still maintains a TS-layer tool implementation for one adapter; doesn't simplify the role-scoping model and doesn't unlock Codex.

## Consequences

**Easier:**

- `src/tool/*` retires (eleven files; the entire Tool Layer Contract). Tests asserting tool-layer truncation strategies and per-tool size handling delete with it.
- Adding a new adapter (Goose, OpenCode, future CLIs) is a discrete `AgentDef` entry plus a stream parser — no parallel tool palette per adapter.
- Codex's `--output-schema` server-side validation makes the spec §1 "one-shot retry on malformed output" path either dead code or reserved for adapters without native schema support — the Gatekeeper's typed verdict is enforced at the agent boundary.
- The role-to-invocation-flag mapping is small, declarative, and lives next to each `AgentDef` — easier to audit than the spread between `toolset.ts`, `mcp-server.ts`, and `ai-sdk-tools.ts` today.

**Harder:**

- Adapter-side violation events vary in shape (Codex JSONL `error` events; Claude Code SDK has no first-class violation channel). Cycle log uniformity at the violation layer is reduced; either we normalize at the stream-parser layer or accept that adapter-phase violations are sparser than ASRT-instrumented orchestrator-side spawns.
- Stream parsers are now load-bearing — schema drift on Codex's JSONL event taxonomy or Claude Code SDK's `SDKResultMessage` shape becomes a runtime concern, not a tool-call concern. Mitigation: pinned versions, tripwire smoke tests of the kind already in place for `claude-cli`.
- Loss of fine-grained per-tool palettes per role. Codex's `--sandbox` is binary at the role level (read-only vs. workspace-write); the current model could trim Worker tools beyond just bash + edit. In practice we never used that finer-grained control — Worker's palette has always been "the full set" in spec §3.

**What would invalidate this:**

- A class of agent tasks legitimately needs orchestrator-side per-tool-call interception (per-call validation, custom rate limiting, per-tool audit). Codex's approval mode and Claude SDK's SDK callbacks cover most cases; if neither is sufficient, the model reverts to per-adapter MCP injection (the Goose `requestPermission` shape would lead).
- Codex `--output-schema` regresses or becomes consistently unreliable across model versions (cf. [openai/codex#4181](https://github.com/openai/codex/issues/4181) for the v0.41.0 instance) such that the orchestrator-side validation retry remains the load-bearing mechanism — in which case the simplification was overstated and the schema retry stays first-class.
- A new in-process SDK arrives that ships sandbox + tool primitives we'd otherwise borrow from Codex. Path forward at that point: a third adapter under the same `AgentDef` shape, not a return to orchestrator-owned palettes.
