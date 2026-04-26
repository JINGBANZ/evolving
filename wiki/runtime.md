# Agent runtime

The runtime is the component that drives each pipeline phase (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Given a system prompt, an input, a tool palette, and a working directory, it runs the agent to completion and returns the final structured output.

It is a pluggable boundary. V1 ships one backend, `claude-cli`. The interface is designed so future backends (direct Anthropic SDK, OpenAI, Gemini, …) can slot in without orchestrator changes. See [runtime-backend-survey.md](./runtime-backend-survey.md) for evaluations of candidate backends not yet implemented.

## Interface

The authoritative type definition lives in [specification.md §2](./specification.md#2-agent-runtime-interface). In summary:

- `run({ systemPrompt, input, tools, timeoutMs, workingDir }) → AgentResult`
- `AgentResult = { output, tokensUsed, durationMs, status }`
- `status ∈ { "ok", "timeout", "error" }`

The orchestrator calls `run()` once per phase. It never nests runtime calls or reuses an `AgentRuntime` across phases.

## v1 backend: `claude-cli`

### Per-phase fresh subprocess

Each phase spawns a fresh Claude Code subprocess via the Claude Agent SDK's `query()`. Scout, Worker, and Gatekeeper each get their own process, exit, and measured tokens. The orchestrator does not reuse one long-lived Claude Code session across phases. See [decisions/006](./decisions/006-runtime-adapter.md) for the trade-off against session-reuse.

### Invocation shape

The runtime calls `query({ prompt, options })` from `@anthropic-ai/claude-agent-sdk` — the SDK manages the subprocess, MCP transport, and message stream. The `Options` object passed in is:

```ts
{
  systemPrompt:    <role prompt>,                       // full replacement (string form, not the preset shape)
  cwd:             <project root>,
  tools:           [],                                  // disable every Claude Code built-in
  mcpServers:      { evolving: <in-process MCP server> },
  allowedTools:    ["mcp__evolving__<tool>", ...],      // role palette from §3
  abortController: <per-phase timeout>,
}
```

The fields are load-bearing:

- **`systemPrompt: string` is a full replacement.** The string form replaces Claude Code's default system prompt entirely. The `{ type: 'preset', preset: 'claude_code', append: '...' }` form would leak the default into agent context; that is a regression.
- **`tools: []` disables every Claude Code built-in.** The SDK's empty-base-set option drops `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, `Agent`, and any future built-ins in one move. See [decisions/006](./decisions/006-runtime-adapter.md) for why the built-ins are disabled. No deny-list maintenance needed.
- **`mcpServers` registers the in-process MCP server** constructed by the runtime. See *In-process MCP server* below.
- **`allowedTools` enumerates the role's MCP-prefixed palette** from [specification.md §3](./specification.md#3-tool-permissions-per-agent). Scout/Gatekeeper get read-only tools; Worker adds `runCommand`, `writeFile`, and (when `boundaries.allowDelete: true`) `deleteFile`; Retrospector gets `readLog` and a scoped `readFile`. The SDK auto-allows these without prompting.
- **`abortController`** is the per-phase timeout handle (see *Tripwires* below).

V1 does not consume intermediate streaming events; the runtime drains the message stream and reads the final `SDKResultMessage` for `result` (output) and `usage.input_tokens + output_tokens` (token count). See [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md).

### In-process MCP server

Tools live under `src/tool/*.ts`. Each module exports a `Tool<TInput>`: `{ name, description, inputSchema, execute, maxResultSizeChars? }` producing a `ToolResult` per the Tool Layer Contract ([specification.md §3](./specification.md#tool-layer-contract)). A tool may be a static export (`readFile`, `listFiles`, `searchFiles`) or a factory product — `createRunCommand({ allowedCommands, … })` returns a closure-bound `Tool` so config stays out of `ToolContext`. The runtime treats both shapes identically.

`src/agent-runtime/mcp-server.ts` wraps these into an SDK MCP server via `createSdkMcpServer({ name: "evolving", tools })`. Each tool's Zod object schema becomes the MCP tool's input schema; the structured `ToolResult { data, isError }` becomes a `CallToolResult` with one text-content block; the per-tool `maxResultSizeChars` hard backstop runs *after* the tool's own size strategy. The MCP name prefix is `mcp__evolving__<tool>`; the role-specific `allowedTools` value is built from this prefix plus the tool names for that role.

### Tripwires

Three mechanisms can terminate a phase:

- **Per-phase wall-clock budget** — `runtime.timeBudget.<phase>` from config (see [specification.md §7](./specification.md#7-time-budget-allocation-defaults)). The runtime owns this — it sets a `setTimeout` that aborts the `AbortController` passed to `query()`, the SDK tears down the subprocess, and the runtime returns `status: "timeout"`. The orchestrator translates that into a `crash` cycle with `phase: <name>`.
- **Cumulative token cap** — `safety.maxTokensPerCycle`. Evaluated after each phase returns. If the running total exceeds the cap, the cycle resolves as `crash`.
- **Whole-cycle timeout** — `runtime.timeoutMinutes`. The outer cap; kills anything still running when the cycle exceeds it.

V1 does not inspect streaming tool-call events and does not run a per-turn loop detector. A Worker stuck in a tight loop burns its full wall-clock budget before the orchestrator notices. See [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md) for the reasoning and the revival criterion.

## What the runtime does not do

- **It does not choose the tool palette.** The orchestrator passes `tools` per phase via `buildToolset(role, config, paths)` from `src/agent-runtime/toolset.ts`, which materializes the toolset map in [specification.md §3](./specification.md#3-tool-permissions-per-agent).
- **It does not validate agent output.** The orchestrator runs `Schema.safeParse()` on the returned `output` string and decides whether to retry or crash. See [specification.md §1](./specification.md#1-agent-output-schemas).
- **It does not own branch safety or git state.** The orchestrator owns all git operations (checkpoint, reset, commit). The runtime never calls git.

## Maintenance invariants

- **`tools: []` is the disable-all-built-ins lever.** Do not pass a `tools: [...non-empty...]` or `tools: { type: 'preset', preset: 'claude_code' }` from the runtime — either form would re-enable Claude Code built-ins and break ADR 006's invariant. New SDK option shapes that override this layer must be vetted before adoption.
- **Do not pass `agents` from the runtime.** The SDK's `agents` option lets the model invoke subagents via the Agent tool, and each subagent has its own `tools` palette that *bypasses* the parent's `tools: []` disable. Adding `agents` for any reason silently re-opens Bash/Read/Edit/etc. inside the subagent. If subagent dispatch ever becomes desirable, the orchestrator must thread the same `tools: []` discipline through every subagent definition.
- **`systemPrompt` must stay a plain string.** Switching to the `{ type: 'preset', preset: 'claude_code', append: '...' }` form would re-introduce Claude Code's default system prompt. Any future need for shared prefix content goes through the orchestrator's preamble assembly, not the SDK preset.
- **The SDK is pinned in `package.json`.** When upgrading `@anthropic-ai/claude-agent-sdk`, audit the `Options` shape for changes to `tools` / `agents` semantics and the `SDKResultMessage` shape (we read `subtype === "success"`, `result`, and the cached + uncached token fields on `usage`).
