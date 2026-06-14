# 013. The `ai-sdk` runtime backend uses Vercel AI SDK in-process, not a subagent CLI

**Status:** superseded by [018](./018-adapters-bring-their-own-tools.md); backend removed by [034](./034-remove-ai-sdk-backend.md)

> The `ai-sdk` backend has since been removed entirely — see [ADR 034](./034-remove-ai-sdk-backend.md). This ADR is retained for the historical rationale: why AI SDK was chosen over the alternatives at the time.

## Context

The `claude-code` backend ([ADR 006](./006-runtime-adapter.md)) is locked to Anthropic's subscription. To support OpenAI, Google, local models, and to let users pick a provider via config, Evolving needed a second `AgentRuntime` backend. The candidates fell into two shapes:

- **In-process tool-calling SDKs** — call a multi-provider SDK like `ai` (Vercel AI SDK), LangChain.js, or a per-provider SDK directly. The runtime's outer `AbortController` and the inner tool-calling loop both live in TS, in the same process as the orchestrator.
- **Standalone coding agents driven as subagents** — spawn an open-source coding agent (Goose, Codex CLI, OpenCode, Crush, …) as a subprocess and talk to it over a protocol (ACP, JSON-RPC, JSONL events). The agent runs its own inner loop; Evolving wraps the lifecycle.

Both shapes can drive the spec's `AgentRuntime.run(...)` interface ([specification.md §2](../specification.md#2-agent-runtime-interface)). The choice affects: how Evolving's `Tool<T>[]` palette is injected, where per-call validation hooks live, how token usage is reported, and whether Evolving owns the inner loop or delegates it.

The full evaluation of standalone-agent candidates is in [runtime-backend-survey.md](../runtime-backend-survey.md).

## Decision

The new backend uses Vercel AI SDK v6 in-process — one `generateText` call per phase, multi-provider via the standard `provider/model` string id. The runtime resolves each prefix against a small registry that maps it to a provider-native `@ai-sdk/<provider>` package (e.g. `@ai-sdk/deepseek`); each package reads its own API key from the environment (`DEEPSEEK_API_KEY`, etc.). `evolving init` captures the key at setup time and writes it to a gitignored `.env`. (The implementation has since been removed — see [ADR 034](./034-remove-ai-sdk-backend.md).)

Evolving's existing `Tool<T>[]` palette adapts to AI SDK's `ToolSet` rather than being replaced — preserving the Tool Layer Contract from [specification.md §3](../specification.md#3-tool-permissions-per-agent) (Zod input schemas, the per-tool hard backstop, `isError` propagation).

## Alternatives considered

- **Standalone coding agents as subagents (Goose, Codex CLI, OpenCode).** All three implement the spec interface end-to-end and ship a real tool palette of their own, but each adds a subprocess hop, a second permission system to reason about, and version drift between Evolving and the agent. Worse, they want to own the inner loop and impose their own session/recipe/extension model on top of Evolving's outer Scout → Worker → Gatekeeper orchestrator. Codex CLI and Goose remain viable for a future *third* backend ([runtime-backend-survey.md](../runtime-backend-survey.md)) — they aren't ruled out, just not the right shape for the next addition. Crush was excluded outright until [charmbracelet/crush#1034](https://github.com/charmbracelet/crush/issues/1034) ships structured output.
- **LangChain.js / LangGraph / Mastra.** Bigger frameworks that want to own more than the inner loop — workflows, RAG, deployment shapes. Overkill for a "wrap a multi-provider tool-calling loop" task that's the only thing Evolving needed from this layer.
- **Direct provider SDKs (`@ai-sdk/openai`, `@ai-sdk/anthropic`, …) wired one at a time.** Doable, but each provider would need its own factory and its own tool-loop driver. AI SDK v6's unified shape collapses N adapters into one. Direct provider passthrough is preserved as a future extension — `createAiSdkRuntime` accepts a string today, and it could accept a `LanguageModel` instance later without a config-schema change.
- **Replace `src/tool/` with `vercel-labs/bash-tool` instead of adapting Evolving's existing tools.** `bash-tool` ships ready-made `bash` / `readFile` / `writeFile` plus an `onBeforeBashCall` hook into which Evolving's `validate-command.ts` / `mutation-policy.ts` would plug. Tempting — it would let most of `src/tool/` retire. Rejected for *this* commit because (a) it's a much larger change with its own risk surface, (b) Evolving's typed per-tool schemas (`readFile(path, offset, limit)`) give the model more structured intent than a single `bash` string, and (c) it can be done independently after the AI SDK adapter is proven. Tracked as a future option, not committed.

## Consequences

**Easier:**
- One AI SDK adapter unlocks Anthropic, OpenAI, Google, Bedrock, Vertex, Ollama, and ~10 more providers via AI Gateway model strings — Evolving's config gets one knob (`runtime.model`) for switching.
- Evolving's outer Scout → Worker → Gatekeeper loop stays unchanged. The new backend implements the same `AgentRuntime` interface; `runtimeFromConfig` dispatches at the seam.
- The same `Tool<T>` instances drive both backends. Tool changes land once and apply to both runtimes; tool-layer tests don't fork.
- Per-call tool validation lives in TS (the `Tool.execute` body), exactly as it does for `claude-code`. No second permission system to reason about.

**Harder:**
- A second SDK to track. Major releases break the surface (e.g. v4 → v5 renamed `parameters` → `inputSchema` and `maxSteps` → `stopWhen`); adopting v7 will need a similar audit. Pin the version in `package.json` and budget for a periodic upgrade.
- AI SDK's defaults bite: `stopWhen` defaults to `stepCountIs(1)` (no tool loop) and `tools` is heavily overloaded so test seams need explicit shape wrangling. The runtime set `stepCountIs(maxSteps)` explicitly to work around this (the backend has since been removed — see [ADR 034](./034-remove-ai-sdk-backend.md)).
- `result.finishReason` carries more states than `claude-code`'s `subtype` does. The runtime maps any non-`stop` reason (`tool-calls`, `length`, `error`, …) to `status: "error"` with a diagnostic, which is correct for Evolving's "schema-parse, retry once, crash on second failure" pattern but discards a nuance: a `tool-calls` finish is the runtime's own step cap firing, not a model fault. A future improvement could distinguish them.

**What would invalidate this:**
- If AI SDK abandons multi-provider support or pivots to a shape that no longer expresses Evolving's tool-calling needs (e.g. removes `stopWhen` overrides), Evolving migrates to direct provider SDKs and re-introduces an N-provider factory layer.
- If a standalone subagent matures to where its inner loop is meaningfully better than what AI SDK + Evolving's prompts produce (notably: aggressive context compaction, repo-mapping, or diff-application heuristics), and the cost of subprocess + protocol drift is offset by that quality gain, add a third backend per [runtime-backend-survey.md](../runtime-backend-survey.md). The dispatcher's `default: const _exhaustive: never = r` already enforces the next variant be wired through `runtimeFromConfig`.
