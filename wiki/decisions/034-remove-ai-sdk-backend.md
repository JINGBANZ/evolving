# 034. Remove the `ai-sdk` runtime backend

**Status:** accepted (supersedes the backend introduced in [013](./013-ai-sdk-runtime.md))

## Context

The `ai-sdk` backend — an in-process Vercel AI SDK `generateText` call introduced in [ADR 013](./013-ai-sdk-runtime.md) — had been carried in a half-retired state. [ADR 018](./018-adapters-bring-their-own-tools.md) and [ADR 019](./019-claude-code-sandbox-supersedes-runcommand.md) moved the project to adapters that bring their own host tools and OS sandbox; `ai-sdk` has neither (it ships an empty `ToolSet` and no host sandbox), so it ran without tool calls and without the per-role kernel confinement the other two backends rely on. It was already hidden from the `evolving init` picker (`HIDDEN_AT_INIT`), reachable only by hand-editing `.evolving/config.json`, with a deferred "drop it vs. resurface it" decision sitting in `status.md`.

It also pulled real weight: the `ai` + `@ai-sdk/*` dependencies, a provider registry, a token-accounting path keyed to the SDK's usage shape, and a `.env` API-key capture flow in `evolving init` that conflicted with the new agent-driven init (the key was written to `.env` after the init agent had already run, so an `ai-sdk`-backed init agent would authenticate with no key).

## Decision

Remove the `ai-sdk` backend entirely. Drop the adapter (`src/agent-runtime/adapters/ai-sdk.ts`), the `aiSdkRuntime` schema variant, the dispatcher arm, the `BACKEND_INIT` entry and its model presets, the init-time `.env`/`envWrites` capture machinery, the `ai` + `@ai-sdk/deepseek` dependencies, and the associated tests and docs. The shipping backends are now `claude-code` and `codex` — both bring their own tools and OS sandbox.

## Alternatives considered

- **Keep it hidden, as-is.** Status quo. Rejected: it was dead weight (deps, code, docs, a latent init bug) guarded only by a picker filter, and the "BYOK against any provider" use case it served is better met by a future adapter built on the ADR 018 `bringsTools=true` model than by an un-sandboxed, tool-less SDK call.
- **Resurface it as the canonical BYOK path.** The other fork of the deferred decision. Rejected for now: doing it properly means a tool-bearing, sandboxed adapter — a new design, not a re-enable of this one. Nothing here is worth preserving for that; it can be built fresh if and when BYOK is prioritized.

## Consequences

- `.evolving/config.json` accepts only `claude-code` and `codex`; an existing config pinned to `ai-sdk` now fails schema validation with a clear error rather than running un-sandboxed. No migration shim — the backend was never surfaced in init.
- `evolving init` no longer writes API keys to `.env`; the `.env` gitignore entry and the PR-writer secret-path denies stay (they guard user secrets independent of this backend).
- The `ai` + `@ai-sdk/deepseek` dependencies are gone, shrinking the install and the upgrade-audit surface ([ADR 013](./013-ai-sdk-runtime.md) listed three SDK shapes the runtime read directly).
- What would invalidate this: a prioritized "bring your own provider" requirement. The successor is a new tool-bearing adapter under the ADR 018 model, not a revival of this one.
