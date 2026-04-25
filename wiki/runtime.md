# Agent runtime

The runtime is the component that drives each pipeline phase (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Given a system prompt, an input, a tool palette, and a working directory, it runs the agent to completion and returns the final structured output.

It is a pluggable boundary. V1 ships one backend, `claude-cli`. The interface is designed so future backends (direct Anthropic SDK, OpenAI, Gemini, …) can slot in without orchestrator changes.

## Interface

The authoritative type definition lives in [specification.md §2](./specification.md#2-agent-runtime-interface). In summary:

- `run({ systemPrompt, input, tools, timeoutMs, workingDir }) → AgentResult`
- `AgentResult = { output, tokensUsed, durationMs, status }`
- `status ∈ { "ok", "timeout", "error" }`

The orchestrator calls `run()` once per phase. It never nests runtime calls or reuses an `AgentRuntime` across phases.

## v1 backend: `claude-cli`

### Per-phase fresh subprocess

Each phase spawns a fresh `claude` subprocess. Scout, Worker, and Gatekeeper each get their own process, exit, and measured tokens. The orchestrator does not reuse one long-lived Claude Code session across phases. See [decisions/006](./decisions/006-runtime-adapter.md) for the trade-off against session-reuse.

### Invocation shape

```
claude -p <input>
  --system-prompt <role prompt>                      # full replacement, not append
  --disallowedTools "Read,Edit,Write,Bash,Grep,Glob,Agent,..."
  --mcp-config <in-process evolving MCP>
  --allowedTools "mcp__evolving__<tool>,..."          # role's palette from §3
  --output-format json                                # not stream-json
  --cwd <project root>
```

The flags are load-bearing:

- **`--system-prompt` is full replacement.** Replaces Claude Code's default system prompt entirely. `--append-system-prompt` would leak the default into agent context; that is a regression.
- **`--disallowedTools` covers every Claude Code built-in** (`Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, `Agent`, and any new ones Claude Code ships). See [decisions/006](./decisions/006-runtime-adapter.md) for why the built-ins are disabled.
- **`--mcp-config` points at an in-process MCP server** constructed by the runtime. See *In-process MCP server* below.
- **`--allowedTools` filters to the role's palette** from [specification.md §3](./specification.md#3-tool-permissions-per-agent). Scout/Gatekeeper get read-only tools; Worker adds `runCommand`, `writeFile`, and (when `boundaries.allowDelete: true`) `deleteFile`; Retrospector gets `readLog` and a scoped `readFile`.
- **`--output-format json`** returns one final JSON object per phase. V1 does not consume streaming tool events; see [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md).

### In-process MCP server

Tools live under `src/tool/*.ts`. Each module exports a `Tool<TInput>`: `{ name, description, inputSchema, execute, maxResultSizeChars? }` producing a `ToolResult` per the Tool Layer Contract ([specification.md §3](./specification.md#tool-layer-contract)). A tool may be a static export (`readFile`, `listFiles`, `searchFiles`) or a factory product — `createRunCommand({ allowedCommands, … })` returns a closure-bound `Tool` so config stays out of `ToolContext`. The runtime treats both shapes identically.

The runtime wraps these into an MCP server via the Claude Agent SDK's `createSdkMcpServer()` and passes that server's config to the subprocess via `--mcp-config`. The MCP name prefix is `mcp__evolving__<tool>`; the role-specific `--allowedTools` value is built from this prefix plus the tool names for that role.

### Tripwires

Three mechanisms can terminate a phase:

- **Per-phase wall-clock budget** — `runtime.timeBudget.<phase>` from config (see [specification.md §7](./specification.md#7-time-budget-allocation-defaults)). The orchestrator kills the subprocess on elapsed; the cycle resolves as `crash` with `phase: <name>`.
- **Cumulative token cap** — `safety.maxTokensPerCycle`. Evaluated after each phase returns. If the running total exceeds the cap, the cycle resolves as `crash`.
- **Whole-cycle timeout** — `runtime.timeoutMinutes`. The outer cap; kills anything still running when the cycle exceeds it.

V1 does not inspect streaming tool-call events and does not run a per-turn loop detector. A Worker stuck in a tight loop burns its full wall-clock budget before the orchestrator notices. See [decisions/007](./decisions/007-defer-streaming-and-loop-detector.md) for the reasoning and the revival criterion.

## What the runtime does not do

- **It does not choose the tool palette.** The orchestrator passes `tools` per phase via `buildToolset(role, config, paths)` from `src/agent-runtime/toolset.ts`, which materializes the toolset map in [specification.md §3](./specification.md#3-tool-permissions-per-agent).
- **It does not validate agent output.** The orchestrator runs `Schema.safeParse()` on the returned `output` string and decides whether to retry or crash. See [specification.md §1](./specification.md#1-agent-output-schemas).
- **It does not own branch safety or git state.** The orchestrator owns all git operations (checkpoint, reset, commit). The runtime never calls git.

## Maintenance invariants

- When Claude Code adds a new built-in tool, add it to `--disallowedTools`. A built-in not on the deny list silently becomes available to agents. Pin the Claude Code version in dev/CI and audit its built-in catalog on upgrade.
- A smoke test asserts that Claude Code's default system prompt is absent from the agent session — a regression to `--append-system-prompt` would leak it.
- The `stream-json` event schema is [not formally documented](https://github.com/anthropics/claude-code/issues/24594). V1 does not depend on it (`--output-format json` is stable). Any future stream-json consumer must tolerate unknown event types.
