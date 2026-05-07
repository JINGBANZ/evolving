# Agent runtime

The runtime is the component that drives each pipeline phase (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Given a system prompt, an input, a tool palette, and a working directory, it runs the agent to completion and returns the final structured output.

It is a pluggable boundary. Three backends ship: `claude-cli` (drives a Claude Code subprocess), `ai-sdk` (in-process Vercel AI SDK call against any provider, defaulting to AI Gateway), and `codex` (drives the OpenAI Codex CLI as a subprocess). Users pick via `runtime.backend` in `evolving.config.json`. The interface admits more backends without orchestrator changes — see [runtime-backend-survey.md](./runtime-backend-survey.md) for evaluations of candidate backends not yet implemented.

## Interface

The authoritative type definition lives in [specification.md §2](./specification.md#2-agent-runtime-interface). In summary:

- `run({ systemPrompt, input, tools, timeoutMs, workingDir }) → AgentResult`
- `AgentResult = { output, tokensUsed, durationMs, status }`
- `status ∈ { "ok", "timeout", "error" }`

The orchestrator calls `run()` once per phase. It never nests runtime calls or reuses an `AgentRuntime` across phases.

## Backend dispatch

`src/agent-runtime/runtime.ts` exposes `runtimeFromConfig(config)` — a one-call dispatcher that switches on `config.runtime.backend` and constructs the right `AgentRuntime`. `evolving run` calls it once at startup; the same runtime instance is reused across every cycle's three phases. Test harnesses bypass dispatch by passing a `runtimeFactory` through `RunCommandIO` directly.

The dispatcher uses TypeScript exhaustiveness (`const _exhaustive: never = r`) so adding a backend variant to `src/schema/config.ts` without updating the switch fails to compile.

## Backend: `claude-cli`

### Per-phase fresh subprocess

Each phase spawns a fresh `claude` CLI subprocess directly via `node:child_process.spawn`. Scout, Worker, Gatekeeper, and Retrospector each get their own process, exit, and measured tokens. The orchestrator does not reuse one long-lived Claude Code session across phases. The adapter lifecycle lives in [`src/agent-runtime/adapters/claude-cli.ts`](../src/agent-runtime/adapters/claude-cli.ts).

Per-role OS isolation and the agent's tool palette come from the Claude Code host itself: built-in `Read`, `Edit`, `Write`, `Glob`, `Grep`, and `Bash` are gated by the host's permission rules and (for `Bash`) confined by an OS-level sandbox — Seatbelt on macOS, [bubblewrap](https://github.com/containers/bubblewrap) on Linux. See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md) for the rationale and the [Claude Code sandboxing docs](https://code.claude.com/docs/en/sandboxing) for the host-side mechanism.

### Invocation shape

The adapter assembles argv, spawns the binary, writes one stream-json user turn to stdin, closes stdin, and parses stdout line-by-line:

```
claude
  -p
  --output-format=stream-json
  --input-format=stream-json
  --settings <inline JSON>          # per-role; see below
  --system-prompt <role prompt>     # full replacement, no Claude Code preset prefix
```

- **stdin protocol.** A single line — `{"type":"user","message":{"role":"user","content":<input>}}\n` — followed by EOF. Multi-turn input is not used.
- **stdout protocol.** Line-buffered JSONL on the stream-json envelope. Stderr accumulates separately and contributes the last three lines to the diagnostic on a non-zero exit.
- **`--system-prompt <text>` is the full replacement.** It replaces Claude Code's default system prompt entirely; the host's preset prefix never enters agent context.
- **`--settings <inline JSON>`** is the per-role configuration object built by [`buildClaudeSettings`](../src/agent-runtime/adapters/claude-settings.ts). The Claude Code CLI accepts this inline payload as well as a settings-file path; passing it inline avoids a per-cycle file write.

### Per-role settings

[`buildClaudeSettings`](../src/agent-runtime/adapters/claude-settings.ts) emits one of three shapes keyed on `AgentRunOptions.role`. Every shape sets `sandbox.enabled: true`, `sandbox.failIfUnavailable: true`, and `sandbox.network.allowedDomains` to the orchestrator-provided list (model API plus `runtime.allowedDomains` from `evolving.config.json`).

| Role | `filesystem.allowRead` | `filesystem.allowWrite` | `filesystem.denyWrite` | `permissions.allow` | `permissions.deny` |
|---|---|---|---|---|---|
| `scout` | `[worktree]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |
| `worker` | `[worktree]` | `[worktree]` | `[worktree/.git]` | `Read(*)`, `Edit(*)`, `Write(*)`, `Glob(*)`, `Grep(*)`, `Bash(*)` | — |
| `gatekeeper` | `[worktree]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |
| `retrospector` | `[worktree, logPath]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |

Scout and Gatekeeper share an identical settings shape — both are read-only review roles over the worktree. Retrospector widens `allowRead` to include the cycle log path so a native `Read(<logPath>)` succeeds; the Retrospector arm of `buildClaudeSettings` throws if `logPath` is absent. Worker is the only role with write access, scoped to the worktree and explicitly denying writes under `.git`. The full [Claude Code settings docs](https://code.claude.com/docs/en/settings#sandbox-settings) describe the sandbox/permissions schema in detail.

### Stream parsing

[`parseClaudeStreamLine`](../src/agent-runtime/adapters/claude-stream.ts) consumes one stdout line and returns a typed event or `null`. The adapter accumulates events and folds them via `extractFinalResult`. Four event kinds are recognized:

- **`system-init`** — session start (carries `session_id`, `cwd`).
- **`system-violation`** — sandbox violation from the host (carries `tool`, `message`); collected for the diagnostic on a non-zero exit and surfaced into the cycle log as a `ViolationSummary`.
- **`assistant-text`** — assistant text block (one per `text` content part).
- **`result`** — terminal aggregate. Carries the final `result` string, the `subtype` (`success` | `error`), and the four `usage` token fields (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`); the parser sums all four for the per-cycle token cap.

Malformed lines and unrecognized shapes are tolerated — the parser returns `null` and the adapter skips the line. This keeps non-JSON setup output and forward-compatible event types from crashing a cycle.

### `failIfUnavailable: true` is a contract

Per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md), every settings payload this adapter emits sets `sandbox.failIfUnavailable: true` explicitly. Claude Code's documented default is `false` — meaning a missing sandbox dependency (e.g. bubblewrap not installed on a Linux host) silently falls back to *unsandboxed* agent bash. Autonomous cycles cannot accept that fallback: the worktree-as-kernel-boundary guarantee is what makes a Worker mistake recoverable. The adapter is the responsible enforcement point; `buildClaudeSettings` is the single emitter.

### Tripwires

Four mechanisms can terminate a phase:

- **Per-phase wall-clock budget** — `runtime.timeBudget.<phase>` from config (see [specification.md §7](./specification.md#7-time-budget-allocation-defaults)). The runtime owns this — a `setTimeout` aborts the `AbortController` passed to `spawn`, the child is torn down, and the runtime returns `status: "timeout"`. The orchestrator translates that into a `crash` cycle with `phase: <name>` and `crashReason: timed_out`.
- **Event-stream stall detection** — the adapter tracks the timestamp of the last parsed event and aborts when the gap exceeds an inactivity threshold (120s, defined as `STALL_TIMEOUT_MS` in [`src/agent-runtime/adapters/claude-cli.ts`](../src/agent-runtime/adapters/claude-cli.ts); no config knob exposed). Distinct from the wall-clock budget: stall fires when the agent stops emitting *any* events (a hung inference, a stuck tool call, a gateway-side hang); wall-clock fires when the budget elapses regardless of activity. Returns `status: "stalled"`, surfaced as `crashReason: stalled`. A constructor-time `stallTimeoutMs` override exists for tests only.
- **Cumulative token cap** — `safety.maxTokensPerCycle`. Evaluated after each phase returns. If the running total exceeds the cap, the cycle resolves as `crash` with `crashReason: token_budget_exhausted`.
- **Whole-cycle timeout** — `runtime.timeoutMinutes`. The outer cap; kills anything still running when the cycle exceeds it.

The adapter does not inspect intermediate stream events for content (only their arrival timestamps for stall detection) and does not run a per-turn loop detector. A Worker stuck in a tight loop will trip the stall tripwire only if the loop also stops emitting events; an active loop emitting messages every few seconds burns its wall-clock budget instead. See [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md).

### Cycle log violations

Sandbox-violation entries in the cycle log come from two channels under the `ViolationSummary` schema:

- **Agent-side** — `system-violation` events from Claude Code's stream-json on this adapter's stdout, surfaced by [`parseClaudeStreamLine`](../src/agent-runtime/adapters/claude-stream.ts). These cover the agent's `Bash` subprocesses and any file-tool denials enforced by the host's permission rules.
- **Orchestrator-side** — ASRT violation events from `runTests`, `runMetrics`, and `setup` spawns wrapped by `src/sandbox/manager.ts`, per [ADR 017](./decisions/017-asrt-process-sandbox.md).

`ViolationSummary` unifies the two sources; the cycle log consumer does not distinguish them by origin. See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md) for the split between agent-path and orchestrator-path enforcement.

## Backend: `ai-sdk`

### In-process call to Vercel AI SDK

Each phase calls `generateText({ model, system, prompt, tools, stopWhen, abortSignal })` from `ai@6` directly in-process. No subprocess, no IPC, no MCP server — Evolving's `Tool<T>[]` palette is converted to AI SDK's `ToolSet` via `buildAiSdkTools` (`src/agent-runtime/ai-sdk-tools.ts`) and passed in the `tools` parameter.

### Configuration shape

```jsonc
"runtime": {
  "backend": "ai-sdk",
  "model": "deepseek/deepseek-v4",          // <provider>/<model>; provider must be wired
  "maxSteps": 50,                            // optional; default 50
  "timeoutMinutes": 15,
  "timeBudget": { "scout": 3, "worker": 9, "gatekeeper": 3 }
}
```

### Provider routing

Models are passed as strings (`"<provider>/<model>"`). The runtime resolves the `<provider>` prefix against a small registry in `src/agent-runtime/adapters/ai-sdk.ts` (`MODEL_PROVIDERS`) that maps each prefix to a provider-native package (e.g. `@ai-sdk/deepseek`) and the env var that package reads its API key from (e.g. `DEEPSEEK_API_KEY`). Adding a new provider is a three-step change: install the `@ai-sdk/<provider>` package, add a `MODEL_PROVIDERS` entry, and (optionally) add a preset to the init flow's curated model list. An unknown prefix throws `UnknownProviderError` at runtime construction, before any cycle starts.

### Inner loop step cap

`maxSteps` (default 50) caps the number of model→tool→model turns inside a single phase. AI SDK's own default is `stepCountIs(1)` — i.e. no tool loop — so any tool-using runtime must override. The orchestrator's `runtime.timeoutMinutes` outer bound and the per-phase `runtime.timeBudget.<phase>` are still in force above this.

### Tool injection

Tools are the same `Tool<T>` instances the `claude-cli` backend uses. `buildAiSdkTools` wraps each one's Zod input schema and `execute` for the AI SDK's `tool()` factory. The per-tool `maxResultSizeChars` hard backstop runs after the tool's own size strategy, identical to the MCP wrapper. When a tool returns `{ isError: true }`, the wrapper throws `ToolExecutionError` — AI SDK catches the throw and surfaces it as a `tool-error` content part the model sees in the next turn (rather than crashing `generateText`).

### Status mapping

- `finishReason === "stop"` → `status: "ok"`, `output: result.text`.
- Any other `finishReason` (`tool-calls` from step-cap exhaustion, `length` from truncated output, `error`, etc.) → `status: "error"` with `output: "agent ended with finishReason=<reason>: <text>"`. The diagnostic shape parallels the `claude-cli` backend's `errorOutputOf` so crash-learnings consumes a uniform format.
- `abortSignal` aborted by the timeout timer → `status: "timeout"`.
- `generateText` itself throwing (auth, network) → `status: "error"` with the error message as output.

Stall detection is **not** implemented for this backend. AI SDK's `generateText` is a single Promise resolution with no intermediate event channel; mid-call inactivity is not observable without switching to `streamText`. A hung provider request thus surfaces as a wall-clock `timeout` rather than a `stalled` signal. If stall granularity becomes important here, the path is `generateText` → `streamText` plus a chunk-arrival timestamp — same shape as the `claude-cli` backend tracks today.

### Token accounting

Token totals come from `result.totalUsage.inputTokens + outputTokens`. AI SDK's `LanguageModelUsage` exposes the cache breakdown via `inputTokenDetails` (`noCacheTokens` / `cacheReadTokens` / `cacheWriteTokens`); the top-level `inputTokens` is the total input including those cached portions, so a single sum covers everything that hit the wire. Each field can be `undefined` if the provider didn't report it; the runtime defaults to 0 to keep `safety.maxTokensPerCycle` arithmetic well-defined.

### Maintenance invariants

- **AI SDK has no built-in tools to disable.** Unlike Claude Code, there is no `tools: []` lever — tools are *only* what the runtime passes in. ADR 006's "no host built-ins" invariant is satisfied by construction.
- **The `ai` package is pinned in `package.json`.** When upgrading, audit `LanguageModelUsage` (token field shape), `GenerateTextResult.finishReason` enum members, and the `tool({ inputSchema, execute })` shape — all three are read directly by the runtime.
- **`stopWhen` must be set.** The AI SDK default is `stepCountIs(1)`, which means no tool loop. The runtime sets `stepCountIs(maxSteps)` explicitly; do not drop this in any refactor.

## Backend: `codex`

### Per-phase fresh subprocess via `codex exec`

Each phase spawns a fresh `codex exec --json` subprocess. Codex brings its own tool palette (shell + file edit) and its own OS-level sandbox (Seatbelt on macOS, Landlock on Linux), so the orchestrator does not inject Evolving's `Tool<T>[]` palette and the per-cycle `SandboxManager` is unused for the agent's bash. ASRT continues to gate orchestrator-side spawns (`runTests`, `runMetrics`, `setup`). Per [ADR 018](./decisions/018-adapters-bring-their-own-tools.md).

### Invocation shape

```
codex exec
  --cd <workingDir>
  --model <model>             # e.g. gpt-5-codex
  --sandbox <mode>             # read-only for scout/gatekeeper/retrospector;
                               # workspace-write for worker
  --ephemeral                  # do not persist a session rollout file
  --json                       # JSONL event stream on stdout
  <composedInput>              # systemPrompt + "---" + input as positional arg
```

Codex doesn't accept a system-prompt flag, so the adapter prepends the orchestrator's system prompt to the user input separated by `\n\n---\n\n`. Per-role sandbox flows in via `AgentRunOptions.role`; the orchestrator's `runAgent` wrapper threads the phase through.

### JSONL event parser

Codex's `--json` flag emits a structured event stream on stdout. The adapter scans line-by-line for three event types:

- **`item.completed` with `item.type === "agent_message"`** — the agent's text. The most recent one is taken as the final answer.
- **`turn.completed` with `usage`** — `input_tokens + output_tokens` are summed across all turns for the per-cycle token cap.
- **`error`** — any error events are joined into the diagnostic returned on non-zero exit.

Other event types (`thread.started`, `turn.started`, `item.started`, item types `reasoning` / `command_execution` / `file_change` / `mcp_tool_call` / `web_search` / `plan_update`) are ignored. Malformed lines are tolerated — Codex sometimes prints non-JSON setup text before the stream begins.

### Status mapping

- Exit `0` → `status: "ok"`, `output: <final agent_message text>`.
- Non-zero exit → `status: "error"`, `output: codex exec exited <code>: <error events; or "no error event"> [stderr: <last 3 lines>]`.
- Timeout (`AbortController` fires) → `status: "timeout"`.
- Synchronous spawn throw or child `'error'` event → `status: "error"`.

### Authentication

The adapter assumes the user has already configured codex; `evolving init` prompts only for the model id and does not capture or persist credentials. See [Codex's own docs](https://github.com/openai/codex) for the supported auth mechanisms (ChatGPT-account login, env-var-based API keys, etc.) — codex is the source of truth for what it accepts, and evolving deliberately stays out of that loop.

### Maintenance invariants

- **Output field captures only the final `agent_message`.** Intermediate `agent_message` events are overwritten as the stream progresses; the orchestrator's structured-output schema parser sees the last text emitted before `turn.completed`.
- **Token sums include every `turn.completed`.** A multi-turn session pre-`exec` may emit several; we sum input + output across all of them, not just the last.
- **Codex CLI version drift.** The JSONL event taxonomy is stable across recent releases (per `runtime-backend-survey.md`), but a smoke tripwire test pinned to a specific Codex version would catch regressions before they reach production cycles. Currently the adapter has unit tests against synthetic streams only.

## What the runtime does not do

- **It does not choose the tool palette.** The orchestrator passes `tools` per phase via `buildToolset(role, config, paths)` from `src/agent-runtime/toolset.ts`, which materializes the toolset map in [specification.md §3](./specification.md#3-tool-permissions-per-agent).
- **It does not validate agent output.** The orchestrator runs `Schema.safeParse()` on the returned `output` string and decides whether to retry or crash. See [specification.md §1](./specification.md#1-agent-output-schemas).
- **It does not own branch safety or git state.** The orchestrator owns all git operations (checkpoint, reset, commit). The runtime never calls git.

## Maintenance invariants

- **`tools: []` is the disable-all-built-ins lever.** Do not pass a `tools: [...non-empty...]` or `tools: { type: 'preset', preset: 'claude_code' }` from the runtime — either form would re-enable Claude Code built-ins and break ADR 006's invariant. New SDK option shapes that override this layer must be vetted before adoption.
- **Do not pass `agents` from the runtime.** The SDK's `agents` option lets the model invoke subagents via the Agent tool, and each subagent has its own `tools` palette that *bypasses* the parent's `tools: []` disable. Adding `agents` for any reason silently re-opens Bash/Read/Edit/etc. inside the subagent. If subagent dispatch ever becomes desirable, the orchestrator must thread the same `tools: []` discipline through every subagent definition.
- **`systemPrompt` must stay a plain string.** Switching to the `{ type: 'preset', preset: 'claude_code', append: '...' }` form would re-introduce Claude Code's default system prompt. Any future need for shared prefix content goes through the orchestrator's preamble assembly, not the SDK preset.
- **The SDK is pinned in `package.json`.** When upgrading `@anthropic-ai/claude-agent-sdk`, audit the `Options` shape for changes to `tools` / `agents` semantics and the `SDKResultMessage` shape (we read `subtype === "success"`, `result`, and the cached + uncached token fields on `usage`).
