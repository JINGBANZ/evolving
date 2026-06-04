# Agent runtime

The runtime is the component that drives each agent session — pipeline phases (Scout, Worker, Gatekeeper, Retrospector) and off-pipeline roles (PR Writer, Retrospector). Given a system prompt, an input, a role, and a working directory, it runs the agent to completion and returns the final structured output.

It is a pluggable boundary. Three backends ship: `claude-code` (drives a Claude Code subprocess), `ai-sdk` (in-process Vercel AI SDK call against any provider, defaulting to AI Gateway), and `codex` (drives the OpenAI Codex CLI as a subprocess). Users pick via `runtime.backend` in `.evolving/config.json`. The interface admits more backends without orchestrator changes — see [runtime-backend-survey.md](./runtime-backend-survey.md) for evaluations of candidate backends not yet implemented.

## Interface

The authoritative type definition lives in [specification.md §2](./specification.md#2-agent-runtime-interface). In summary:

- `run(opts: AgentRunOptions) → AgentResult`; `AgentRunOptions` includes `signal?: AbortSignal`
- `AgentResult = { output, tokensUsed, durationMs, status }`
- `status ∈ { "ok", "stalled", "timeout", "error", "aborted" }` — `"aborted"` fires when the caller-supplied `signal` fires; distinct from adapter-internal `stalled` / `timeout`

The orchestrator calls `run()` once per phase. It never nests runtime calls or reuses an `AgentRuntime` across phases.

## Backend dispatch

`src/agent-runtime/runtime.ts` exposes `runtimeFromConfig(config)` — a one-call dispatcher that switches on `config.runtime.backend` and constructs the right `AgentRuntime`. `evolving run` calls it once at startup; the same runtime instance is reused across every cycle's three phases. Test harnesses bypass dispatch by passing a `runtimeFactory` through `RunCommandIO` directly.

The dispatcher uses TypeScript exhaustiveness (`const _exhaustive: never = r`) so adding a backend variant to `src/schema/config.ts` without updating the switch fails to compile.

## Backend: `claude-code`

### Per-phase fresh subprocess

Each agent invocation spawns a fresh `claude` CLI subprocess directly via `node:child_process.spawn`. Scout, Worker, Gatekeeper, Retrospector, and PR Writer each get their own process, exit, and measured tokens. The orchestrator does not reuse one long-lived Claude Code session across invocations. The adapter lifecycle lives in [`src/agent-runtime/adapters/claude-code.ts`](../src/agent-runtime/adapters/claude-code.ts).

Per-role OS isolation and the agent's tool palette come from the Claude Code host itself: built-in `Read`, `Edit`, `Write`, `Glob`, `Grep`, and `Bash` are gated by the host's permission rules and (for `Bash`) confined by an OS-level sandbox — Seatbelt on macOS, [bubblewrap](https://github.com/containers/bubblewrap) on Linux. See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md) for the rationale and the [Claude Code sandboxing docs](https://code.claude.com/docs/en/sandboxing) for the host-side mechanism.

### Invocation shape

The adapter assembles argv, spawns the binary, writes one stream-json user turn to stdin, closes stdin, and parses stdout line-by-line:

```
claude
  -p
  --output-format=stream-json
  --input-format=stream-json
  --verbose                         # required by the CLI whenever -p is combined with --output-format=stream-json
  --settings <inline JSON>          # per-role; see below
  --system-prompt <role prompt>     # full replacement, no Claude Code preset prefix
```

- **stdin protocol.** A single line — `{"type":"user","message":{"role":"user","content":<input>}}\n` — followed by EOF. Multi-turn input is not used.
- **stdout protocol.** Line-buffered JSONL on the stream-json envelope. Stderr accumulates separately and contributes the last three lines to the diagnostic on a non-zero exit.
- **`--system-prompt <text>` is the full replacement.** It replaces Claude Code's default system prompt entirely; the host's preset prefix never enters agent context.
- **`--settings <inline JSON>`** is the per-role configuration object built by [`buildClaudeSettings`](../src/agent-runtime/adapters/claude-settings.ts). The Claude Code CLI accepts this inline payload as well as a settings-file path; passing it inline avoids a per-cycle file write.

### Per-role settings

[`buildClaudeSettings`](../src/agent-runtime/adapters/claude-settings.ts) emits one of three shapes keyed on `AgentRunOptions.role`. Every shape sets `sandbox.enabled: true`, `sandbox.failIfUnavailable: true`, and `sandbox.network.allowedDomains` to the orchestrator-provided list (model API plus `runtime.allowedDomains` from `.evolving/config.json`).

| Role | `filesystem.allowRead` | `filesystem.allowWrite` | `filesystem.denyWrite` | `permissions.allow` | `permissions.deny` |
|---|---|---|---|---|---|
| `scout` | `[worktree]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |
| `worker` | `[worktree]` | `[worktree]` | `[worktree/.git]` | `Read(*)`, `Edit(*)`, `Write(*)`, `Glob(*)`, `Grep(*)`, `Bash(*)` | — |
| `gatekeeper` | `[worktree]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |
| `retrospector` | `[worktree, logPath]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |
| `pr-writer` | `[worktree]` | `[]` | — | `Read(*)`, `Glob(*)`, `Grep(*)` | `Edit(*)`, `Write(*)`, `Bash(*)` |

Scout, Gatekeeper, and PR Writer share an identical settings shape — all are read-only review roles over the worktree. Retrospector widens `allowRead` to include the cycle log path so a native `Read(<logPath>)` succeeds; the Retrospector arm of `buildClaudeSettings` throws if `logPath` is absent. Worker is the only role with write access, scoped to the worktree and explicitly denying writes under `.git`. The full [Claude Code settings docs](https://code.claude.com/docs/en/settings#sandbox-settings) describe the sandbox/permissions schema in detail.

### Stream parsing

[`parseClaudeStreamLine`](../src/agent-runtime/adapters/claude-stream.ts) consumes one stdout line and returns an array of typed events — one assistant message can carry multiple content blocks (e.g. a `text` block followed by a `tool_use` block), so each is emitted as its own event. The adapter accumulates events and folds them via `extractFinalResult`. Five event kinds are recognized:

- **`system-init`** — session start (carries `session_id`, `cwd`).
- **`system-violation`** — sandbox violation from the host (carries `tool`, `message`); collected for the diagnostic on a non-zero exit and surfaced into the cycle log as a `ViolationSummary`.
- **`assistant-text`** — assistant text block (one per `text` content part).
- **`tool-use`** — assistant tool-use block (carries `tool`, `input`). Forwarded to the orchestrator's per-call `onActivity` hook so the CLI can print "what is the agent doing" progress lines under each `→ phase` header.
- **`result`** — terminal aggregate. Carries the final `result` string, the `subtype` (`success` | `error`), and the four `usage` token fields (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`); the parser sums all four for the per-cycle token cap.

Malformed lines and unrecognized shapes are tolerated — the parser returns an empty array and the adapter skips them. This keeps non-JSON setup output and forward-compatible event types (e.g. `user` messages carrying `tool_result` payloads, thinking blocks) from failing a cycle.

### `failIfUnavailable: true` is a contract

Per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md), every settings payload this adapter emits sets `sandbox.failIfUnavailable: true` explicitly. Claude Code's documented default is `false` — meaning a missing sandbox dependency (e.g. bubblewrap not installed on a Linux host) silently falls back to *unsandboxed* agent bash. Autonomous cycles cannot accept that fallback: the worktree-as-kernel-boundary guarantee is what makes a Worker mistake recoverable. The adapter is the responsible enforcement point; `buildClaudeSettings` is the single emitter.

### Tripwires

Four mechanisms can terminate a phase:

- **Per-phase wall-clock budget** — `runtime.timeBudget.<phase>` from config (see [specification.md §7](./specification.md#7-time-budget-allocation-defaults)). The runtime owns this — a `setTimeout` aborts the `AbortController` passed to `spawn`, the child is torn down, and the runtime returns `status: "timeout"`. The orchestrator translates that into a failure-origin discard with `phase: <name>` and `code: timed_out`.
- **Event-stream stall detection** — the adapter tracks the timestamp of the most recent non-empty stdout line (parsed or not) and aborts when the gap exceeds an inactivity threshold (120s, defined as `STALL_TIMEOUT_MS` in [`src/agent-runtime/adapters/claude-code.ts`](../src/agent-runtime/adapters/claude-code.ts); no config knob exposed). Distinct from the wall-clock budget: stall fires when the agent stops emitting *any* output (a hung inference, a stuck tool call, a gateway-side hang); wall-clock fires when the budget elapses regardless of activity. Treating unparsed lines as proof of life prevents false stalls during pure tool-use loops, whose `tool_use` / `tool_result` JSON the parser drops from the typed event stream. Returns `status: "stalled"`, surfaced as `code: stalled`. A constructor-time `stallTimeoutMs` override exists for tests only.
- **Caller-supplied `AgentRunOptions.signal`** — the adapter chains this into its race-guarded `AbortController` alongside the per-phase timer. When the signal fires (e.g., second SIGINT hard-abort from the CLI — see [specification.md §9](./specification.md#9-concurrency--locking)), the child is torn down and the adapter returns `status: "aborted"`. Pre-aborted signals short-circuit before spawning. Distinct from `timeout` / `stalled`, which are owned by the adapter's internal timers. The agent child is spawned **`detached`** (its own process group, via `src/agent-runtime/adapters/spawn.ts`) so a terminal Ctrl+C does not reach it directly — only this explicit abort signal tears it down, which is what makes the CLI's two-stage first-SIGINT "let the cycle finish" path work ([ADR 023](./decisions/023-idle-status-for-interrupted-cycles.md)).
- **Cumulative token cap** — `safety.maxTokensPerCycle`. Evaluated after each phase returns. If the running total exceeds the cap, the cycle resolves as a failure-origin discard with `code: token_budget_exhausted`.
- **Whole-cycle timeout** — `runtime.timeoutMinutes`. The outer cap; kills anything still running when the cycle exceeds it.

The adapter forwards intermediate stream events (assistant text, tool-use blocks) to the caller's `AgentRunOptions.onActivity` hook in real time — `runCycle` uses this to surface inline progress in the CLI — but it never inspects them for *control-flow* decisions and does not run a per-turn loop detector. A Worker stuck in a tight loop will trip the stall tripwire only if the loop also stops emitting events; an active loop emitting messages every few seconds burns its wall-clock budget instead. See [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md).

### Cycle log violations

Sandbox-violation entries in the cycle log come from two channels under the `ViolationSummary` schema:

- **Agent-side** — `system-violation` events from Claude Code's stream-json on this adapter's stdout, surfaced by [`parseClaudeStreamLine`](../src/agent-runtime/adapters/claude-stream.ts). These cover the agent's `Bash` subprocesses and any file-tool denials enforced by the host's permission rules.
- **Orchestrator-side** — ASRT violation events from `runTests`, `runMetrics`, and `setup` spawns wrapped by `src/sandbox/manager.ts`, per [ADR 017](./decisions/017-asrt-process-sandbox.md).

`ViolationSummary` unifies the two sources; the cycle log consumer does not distinguish them by origin. See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md) for the split between agent-path and orchestrator-path enforcement.

### Maintenance invariants

- **`sandbox.failIfUnavailable: true` on every emitted settings payload.** Per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md), the documented Claude Code default is `false` — a missing sandbox dependency would silently fall back to *unsandboxed* agent bash. `buildClaudeSettings` is the single emitter of this flag and must keep it set explicitly for every role.
- **Stream-json schema drift.** `parseClaudeStreamLine` reads `system-init`, `system-violation`, `assistant-text`, and `result` shapes from Claude Code's stdout. The parser tolerates unknown shapes by returning `null`, but the four it *does* read (notably `result.usage` with its four token fields and `system-violation`'s `tool` / `message`) are load-bearing. When upgrading the Claude Code CLI, audit those shapes — a silent rename to `usage.input` or a restructured `system-violation` would zero out token accounting or drop violations from the cycle log without crashing.

## Backend: `ai-sdk`

### In-process call to Vercel AI SDK

Each phase calls `generateText({ model, system, prompt, tools, stopWhen, abortSignal })` from `ai@6` directly in-process. No subprocess, no IPC, no MCP server. The `tools` parameter is an empty `ToolSet` — the ai-sdk adapter ships without a tool palette per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md), and the "drop ai-sdk entirely vs. resurface as the canonical BYOK path" decision is deferred. The adapter is hidden from the `evolving init` interactive picker via `HIDDEN_AT_INIT`; power users who opt in via `.evolving/config.json` get a Claude-Code-shaped session with no tool calls.

### Configuration shape

```jsonc
"runtime": {
  "backend": "ai-sdk",
  "model": "deepseek/deepseek-v4",          // <provider>/<model>; provider must be wired
  "maxSteps": 50,                            // optional; default 50
  "timeoutMinutes": 15,
  "timeBudget": { "scout": 5, "worker": 9, "gatekeeper": 3 }
}
```

### Provider routing

Models are passed as strings (`"<provider>/<model>"`). The runtime resolves the `<provider>` prefix against a small registry in `src/agent-runtime/adapters/ai-sdk.ts` (`MODEL_PROVIDERS`) that maps each prefix to a provider-native package (e.g. `@ai-sdk/deepseek`) and the env var that package reads its API key from (e.g. `DEEPSEEK_API_KEY`). Adding a new provider is a three-step change: install the `@ai-sdk/<provider>` package, add a `MODEL_PROVIDERS` entry, and (optionally) add a preset to the init flow's curated model list. An unknown prefix throws `UnknownProviderError` at runtime construction, before any cycle starts.

### Inner loop step cap

`maxSteps` (default 50) caps the number of model→tool→model turns inside a single phase. AI SDK's own default is `stepCountIs(1)` — i.e. no tool loop — so any tool-using runtime must override. The orchestrator's `runtime.timeoutMinutes` outer bound and the per-phase `runtime.timeBudget.<phase>` are still in force above this.

### Tool injection

The adapter passes an empty `ToolSet` to `generateText`. Pending a deferred follow-up ADR (drop ai-sdk entirely vs. resurface as the canonical BYOK path), the backend runs without tool calls. Sessions return whatever text the model produces from prompt + system content alone.

### Status mapping

- `finishReason === "stop"` → `status: "ok"`, `output: result.text`.
- Any other `finishReason` (`tool-calls` from step-cap exhaustion, `length` from truncated output, `error`, etc.) → `status: "error"` with `output: "agent ended with finishReason=<reason>: <text>"`. The diagnostic shape parallels the `claude-code` backend's `errorOutputOf` so crash-learnings consumes a uniform format.
- `abortSignal` aborted by the timeout timer → `status: "timeout"`.
- `abortSignal` aborted by the caller-supplied `AgentRunOptions.signal` → `status: "aborted"` (distinguished from timeout at the adapter level; the race-guarded `AbortController` merges both signals).
- `generateText` itself throwing (auth, network) → `status: "error"` with the error message as output.

Stall detection is **not** implemented for this backend. AI SDK's `generateText` is a single Promise resolution with no intermediate event channel; mid-call inactivity is not observable without switching to `streamText`. A hung provider request thus surfaces as a wall-clock `timeout` rather than a `stalled` signal. If stall granularity becomes important here, the path is `generateText` → `streamText` plus a chunk-arrival timestamp — same shape as the `claude-code` backend tracks today.

### Token accounting

Token totals come from `result.totalUsage.inputTokens + outputTokens`. AI SDK's `LanguageModelUsage` exposes the cache breakdown via `inputTokenDetails` (`noCacheTokens` / `cacheReadTokens` / `cacheWriteTokens`); the top-level `inputTokens` is the total input including those cached portions, so a single sum covers everything that hit the wire. Each field can be `undefined` if the provider didn't report it; the runtime defaults to 0 to keep `safety.maxTokensPerCycle` arithmetic well-defined.

### Maintenance invariants

- **AI SDK has no built-in tools to disable.** Unlike Claude Code, there is no `tools: []` lever — tools are *only* what the runtime passes in. The current `ToolSet` is empty per [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md); a future ADR decides whether to keep the backend at all.
- **The `ai` package is pinned in `package.json`.** When upgrading, audit `LanguageModelUsage` (token field shape), `GenerateTextResult.finishReason` enum members, and the `tool({ inputSchema, execute })` shape — all three are read directly by the runtime.
- **`stopWhen` must be set.** The AI SDK default is `stepCountIs(1)`, which means no tool loop. The runtime sets `stepCountIs(maxSteps)` explicitly; do not drop this in any refactor.

## Backend: `codex`

### Per-phase fresh subprocess via `codex exec`

Each phase spawns a fresh `codex exec --json` subprocess. Codex brings its own tool palette (shell + file edit) and its own OS-level sandbox (Seatbelt on macOS, Landlock on Linux), so the orchestrator does not inject any tool palette and the per-cycle `SandboxManager` is unused for the agent's bash. ASRT continues to gate orchestrator-side spawns (`runTests`, `runMetrics`, `setup`). Per [ADR 018](./decisions/018-adapters-bring-their-own-tools.md).

### Invocation shape

```
codex exec
  --cd <workingDir>
  --model <model>             # e.g. gpt-5-codex; omitted when runtime.model is
                               # unset, so codex uses its own default model
  --sandbox <mode>             # read-only for scout/gatekeeper/retrospector;
                               # workspace-write for worker
  --ephemeral                  # do not persist a session rollout file
  --json                       # JSONL event stream on stdout
  <composedInput>              # systemPrompt + "---" + input as positional arg
```

Codex doesn't accept a system-prompt flag, so the adapter prepends the orchestrator's system prompt to the user input separated by `\n\n---\n\n`. Per-role sandbox flows in via `AgentRunOptions.role`; the orchestrator's `runAgent` wrapper threads the phase through.

### JSONL event parser

Codex's `--json` flag emits a structured event stream on stdout. The adapter scans line-by-line for five event types:

- **`item.completed` with `item.type === "agent_message"`** — the agent's text. The most recent one is taken as the final answer.
- **`item.completed` with `item.type === "reasoning"`** — forwarded to `AgentRunOptions.onActivity` as `assistant-text` so the CLI can surface mid-stream narration alongside tool calls. Not used for the final answer.
- **`item.started` for tool-style items** (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `plan_update`) — forwarded to `onActivity` as `tool-use` with the item's payload stripped of bookkeeping fields (`id`, `status`, `type`). Firing on `started` (not `completed`) matches the claude-code adapter's tool-use-on-emit semantics so the CLI shows work as it begins, not after.
- **`turn.completed` with `usage`** — `input_tokens + output_tokens` are summed across all turns for the per-cycle token cap.
- **`error`** — any error events are joined into the diagnostic returned on non-zero exit.

Other event types (`thread.started`, `turn.started`, `item.started` for text-style items) are ignored. Malformed lines are tolerated — Codex sometimes prints non-JSON setup text before the stream begins.

### Status mapping

- Exit `0` → `status: "ok"`, `output: <final agent_message text>`.
- Non-zero exit → `status: "error"`, `output: codex exec exited <code>: <error events; or "no error event"> [stderr: <last 3 lines>]`.
- Timeout (`AbortController` fires) → `status: "timeout"`.
- Caller-supplied `AgentRunOptions.signal` fired → `status: "aborted"` (chain into the adapter's internal controller; pre-aborted signals short-circuit before spawn). Like `claude-code`, the codex child is spawned `detached` via the shared `defaultSpawn` seam, so a terminal Ctrl+C doesn't reach it directly and the two-stage first-SIGINT path applies here too — see the [claude-code signal tripwire](#backend-claude-code) above and [ADR 023](./decisions/023-idle-status-for-interrupted-cycles.md).
- Synchronous spawn throw or child `'error'` event → `status: "error"`.

### Authentication

`runtime.model` is optional. When omitted, the adapter drops `--model` and codex falls back to its own configured default model — the same deferral the claude-code backend makes. The adapter assumes the user has already configured codex; `evolving init` prompts for a model id (the picker's selection is persisted) and does not capture or persist credentials. See [Codex's own docs](https://github.com/openai/codex) for the supported auth mechanisms (ChatGPT-account login, env-var-based API keys, etc.) — codex is the source of truth for what it accepts, and evolving deliberately stays out of that loop.

### Maintenance invariants

- **Output field captures only the final `agent_message`.** Intermediate `agent_message` events are overwritten as the stream progresses; the orchestrator's structured-output schema parser sees the last text emitted before `turn.completed`.
- **Token sums include every `turn.completed`.** A multi-turn session pre-`exec` may emit several; we sum input + output across all of them, not just the last.
- **Codex CLI version drift.** The JSONL event taxonomy is stable across recent releases (per `runtime-backend-survey.md`), but a smoke tripwire test pinned to a specific Codex version would catch regressions before they reach production cycles. Currently the adapter has unit tests against synthetic streams only.

## Sandbox nesting and in-sandbox coverage

The orchestrator's own subprocesses — `runTests`, `runMetrics`, `setup` — run through ASRT ([ADR 017](./decisions/017-asrt-process-sandbox.md)), and ASRT cannot nest: a process already inside an ASRT sandbox cannot spawn a second one. Tests that launch their own sandboxed child (the `runCycle` / `runCommand` e2e suites) detect the outer sandbox via `SANDBOX_RUNTIME=1` and `skipIf` themselves rather than fail at every spawn.

A consequence worth knowing: those e2e tests carry nearly all the coverage for orchestrator files like `run-cycle.ts` (≈11% without them, ≈98% with them), so **any** in-sandbox suite run — the cycle's own baseline/post-work `runTests`, or a full gate an agent invokes by hand — reports those files well below their real coverage and trips a per-file coverage threshold. This is structural, not flakiness, and harmless to the pipeline: `runTests` treats a coverage-threshold trip with zero test failures as `success` ([specification.md §4](./specification.md#4-test-result-interface), [ADR 022](./decisions/022-test-runner-success-tolerates-secondary-gates.md)), so the cycle never reacts to it. An agent that runs the project's full gate by hand *will* see the trip, though — which is why the Worker prompt treats the orchestrator's configured `testing.command` as the authoritative bar and does not act on a coverage/lint trip when the tests themselves pass ([specification.md §14](./specification.md#14-default-agent-prompt-contents)).

## What the runtime does not do

- **It does not validate agent output.** The orchestrator runs `Schema.safeParse()` on the returned `output` string and decides whether to retry or discard. See [specification.md §1](./specification.md#1-agent-output-schemas).
- **It does not own branch safety or git state.** The orchestrator owns all git operations (checkpoint, reset, commit). The runtime never calls git.
