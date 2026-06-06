# Runtime backend survey

> **Survey date: 2026-04-26.** Versions and links cited here drift quickly — re-check before building against any of these.

Survey of candidate `AgentRuntime` backends. Each section evaluates one CLI against the runtime contract. Implemented backends are documented in [runtime.md](./runtime.md). The agent-runtime interface is fixed by [specification.md §2](./specification.md#2-agent-runtime-interface):

```ts
interface AgentRuntime {
  run(opts: { systemPrompt: string; input: string; tools: Tool<unknown>[]; timeoutMs: number; workingDir: string }): Promise<{
    output: string; tokensUsed: number; durationMs: number; status: "ok" | "timeout" | "error";
  }>;
}
```

What an adapter must deliver against that interface:

1. **Inject the spec's tool palette** ([specification.md §3](./specification.md#3-tool-permissions-per-agent)) and disable every host built-in (the [ADR 006](./decisions/006-runtime-adapter.md) invariant).
2. **Emit a parseable final string** the orchestrator can `Schema.safeParse()` — Gatekeeper's verdict, Scout's task, etc.
3. **Honor a per-phase wall-clock budget** ([runtime.md §Tripwires](./runtime.md#tripwires)) and a per-call working directory.
4. **Report tokens used** so the cumulative-token cap can fire.

Each section below evaluates a candidate against those four. Ratings: **straightforward** / **doable with workarounds** / **structural mismatch**.

The two candidates here are **Codex CLI** (subagent CLI) and **Goose** (subagent CLI with ACP). Crush was evaluated and excluded: as of v0.62.1 it has no `--json` / `--output-schema` mode (open feature request [charmbracelet/crush#1034](https://github.com/charmbracelet/crush/issues/1034)), so an adapter would have to parse a JSON code fence out of unstructured prose for every Gatekeeper verdict. Re-evaluate after #1034 ships.

---

## Codex CLI (`openai/codex`)

### Basics

- **Repo:** `github.com/openai/codex`
- **License:** Apache-2.0.
- **Language:** Rust 96.3%; single static binary.
- **Stars / momentum:** ~77.9k, by far the largest in this category.
- **Maintainer:** OpenAI Applied team. Multiple full-time engineers, daily-to-weekly release cadence.
- **Last release:** v0.125.0, 2026-04-24.
- **Public production users:** OpenAI's published cookbook recipe ("Build Code Review with the Codex SDK"), CI-integration recipes for failing-build auto-fix. Broad enterprise adoption signaled by ZDR and SAML support in the docs.

### Install + invocation

- `npm i -g @openai/codex` or `brew install --cask codex`. Optional `@openai/codex-sdk` for TypeScript embedding (`npm i @openai/codex-sdk`, Node ≥18); a Python SDK exists in editable-install form.
- Headless command: `codex exec` (alias `codex e`). Single-session, exits when the agent decides it's done.
- **Auth for automation:** codex's own auth mechanisms — see codex's docs for the current set of options (`codex login status` verifies the active auth). Evolving stays out of this loop and assumes the user has codex configured.
- **Termination:** process exits at task completion; non-zero exit on auth failure, sandbox violation, schema validation failure, or `git apply` conflict.

### Flags on `codex exec`

| Flag | Purpose |
|---|---|
| `--cd, -C <path>` | Working directory for this run |
| `--model, -m <name>` | Override model (e.g. `gpt-5.4`, `gpt-5.3-codex`) |
| `--profile, -p <name>` | Named config profile |
| `--sandbox, -s {read-only,workspace-write,danger-full-access}` | Per-run sandbox policy |
| `--full-auto` | `workspace-write` + on-request approvals (low-friction default) |
| `--dangerously-bypass-approvals-and-sandbox`, `--yolo` | Disable both gates |
| `--ephemeral` | Don't persist the session rollout file |
| `--json` | Stream JSONL events on stdout |
| `--output-schema <file>` | JSON Schema; final response constrained to it |
| `--output-last-message, -o <file>` | Write final assistant text to a file (still printed to stdout) |
| `--image, -i <path>` | Attach image inputs |
| `--oss` | Use local Ollama-served OSS model |
| `--skip-git-repo-check` | Allow running outside a git repo |
| `-c key=value` (repeatable) | Inline config override |

Plus `codex exec resume [--last|<session-id>] "<prompt>"` for multi-turn (see footgun below).

### Output for programmatic consumption

`--json` produces line-delimited JSONL. Sample stream from the docs:

```jsonl
{"type":"thread.started","thread_id":"0199a213-81c0-7800-8aa1-bbab2a035a53"}
{"type":"turn.started"}
{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Repo contains docs, sdk, and examples directories."}}
{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122}}
```

Event taxonomy: `thread.started` → `turn.started` → repeated `item.started` / `item.completed` (item types: `agent_message`, `reasoning`, `command_execution`, `file_change`, `mcp_tool_call`, `web_search`, `plan_update`) → `turn.completed` (carries usage) → `error` on failure.

For Evolving's Gatekeeper specifically, `--output-schema` constrains the final agent message to a JSON Schema (the adapter generates one from the same Zod schema the orchestrator parses against), and `--output-last-message <path>` writes the constrained JSON to a known file. That maps almost 1:1 onto Evolving's "validate against schema, retry once on failure, discard on second failure" flow — Codex performs the validation server-side and refuses to emit non-conforming output.

**Footguns:**

- [Issue #4181](https://github.com/openai/codex/issues/4181): in v0.41.0, `--output-schema` only worked on `gpt-5` family models because of an over-narrow `model_family.family == "gpt-5"` guard; Codex-family models silently fell back to unconstrained text. Fix in PR #4195. Adapter should pin a known-good model + version.
- [Issue #14343](https://github.com/openai/codex/issues/14343): `--output-schema` is **not** supported on `codex exec resume` — closed as not planned. If multi-turn is ever needed for an Evolving phase, that path doesn't get the structured-output guarantee.

### Tool injection

- **MCP is the supported mechanism.** `codex mcp add <name> -- <stdio command>` for stdio servers, `codex mcp add <name> --url <url> --bearer-token-env-var <var>` for HTTP. Servers can also be declared in the config file or via `-c mcp_servers.<name>=...` overrides per call.
- **Built-in tools.** Codex ships a fixed shell + file-edit toolchain; per-call disabling is not first-class. The `--sandbox read-only` policy effectively neuters write capabilities, and `-c` overrides can disable web search, but a pure "no built-ins" mode requires per-session config the way Crush does.
- **Per-call validation hook.** Approval modes (`untrusted` / `on-request` / `on-failure` / `never`) gate sandbox-violating commands but don't pipe to host code. Host-side validation has to live in the MCP server.
- **Tools run in the host process** when delivered via stdio MCP — same as v1.

### Per-session scope control

- `--cd` per call (good).
- `--sandbox` per call: `read-only` (Scout/Gatekeeper), `workspace-write` (Worker), `danger-full-access` (don't). Sandboxing is enforced via Seatbelt on macOS and Landlock on Linux at the OS level — substantially stronger than per-tool permission allow-lists.
- Git-repo requirement is enforced unless `--skip-git-repo-check` is passed; this is friendly to Evolving's worktree model — Codex *expects* to run inside a repo.
- Worktree-friendly: yes. `--cd <worktree-path>` plus `--ephemeral` keeps no state outside the worktree.

### Provider coverage

Native: OpenAI (GPT-5.x family + Codex-family), local OSS via `--oss`/Ollama. Anthropic and Gemini via the OpenAI-compatible Responses API surface. AI Gateway works via standard env-var pointing. Per-call model override via `-m`; per-call provider via `--profile` or `-c model_provider=...`.

### Resource footprint

- Cold start: tens of milliseconds (Rust static binary, no JIT warmup).
- RAM: tens of MB idle; small task low-hundreds of MB.
- Binary: ~30–60 MB.

### Headless reliability

- Codex CLI is the headless-first option in this survey. The docs explicitly position `codex exec` as the CI surface and ship working CI recipes for failing-build remediation.
- Streams progress to stderr, final message to stdout — clean for piping.
- Schema-drift risk: low. JSONL event taxonomy has been stable across recent releases; the API is documented at developers.openai.com/codex/noninteractive.
- Maintainer attitude: actively cultivated for orchestration use. SDK exists. Resume semantics exist. ZDR + enterprise auth exist.

### Adapter sketch

```ts
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface CodexRuntimeOpts {
  model: string;
  mcpServerCommand: string[];
  sandbox: "read-only" | "workspace-write";
  outputJsonSchema: unknown; // the *agent-output* schema (e.g. Gatekeeper verdict)
}

export function createCodexCliRuntime(opts: CodexRuntimeOpts): AgentRuntime {
  return {
    async run({ systemPrompt, input, tools, timeoutMs, workingDir }) {
      const scratch = mkdtempSync(join(tmpdir(), "evolving-codex-"));
      const schemaPath = join(scratch, "schema.json");
      const lastMsgPath = join(scratch, "out.json");
      writeFileSync(schemaPath, JSON.stringify(opts.outputJsonSchema));

      // Codex doesn't take an inline system prompt flag; prepend it to the user
      // input. (Per-profile `instructions` in ~/.codex/config.toml is the
      // alternative if profile management is acceptable.)
      const composedInput = `${systemPrompt}\n\n---\n\n${input}`;

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      const start = performance.now();

      const child = spawn("codex", [
        "exec",
        "--cd", workingDir,
        "--model", opts.model,
        "--sandbox", opts.sandbox,
        "--ephemeral",
        "--output-schema", schemaPath,
        "--output-last-message", lastMsgPath,
        "--json",
        "-c", `mcp_servers.evolving.command=${opts.mcpServerCommand[0]}`,
        "-c", `mcp_servers.evolving.args=${JSON.stringify(opts.mcpServerCommand.slice(1))}`,
        composedInput,
      ], { signal: ac.signal, env: process.env });

      let totalTokens = 0;
      child.stdout.on("data", (chunk) => {
        for (const line of chunk.toString().split("\n").filter(Boolean)) {
          try {
            const ev = JSON.parse(line);
            if (ev.type === "turn.completed") totalTokens += (ev.usage?.input_tokens ?? 0) + (ev.usage?.output_tokens ?? 0);
          } catch { /* malformed line */ }
        }
      });

      const code = await new Promise<number | null>((res) => child.on("exit", res));
      clearTimeout(timer);
      const durationMs = performance.now() - start;

      if (ac.signal.aborted) return { output: "", tokensUsed: totalTokens, durationMs, status: "timeout" };
      if (code !== 0) return { output: "", tokensUsed: totalTokens, durationMs, status: "error" };

      return { output: readFileSync(lastMsgPath, "utf8"), tokensUsed: totalTokens, durationMs, status: "ok" };
    },
  };
}
```

### Verdict for Evolving: **straightforward.**

Every Evolving primitive has a first-class match: `--cd` for working directory, `--sandbox` for ADR 006-style write-disable, `--output-schema` for Gatekeeper's typed verdict, JSONL `turn.completed` for token accounting, MCP stdio for any orchestrator-injected palette an adapter chose to wire up. The sharp edges are the model-gate footgun on `--output-schema` (pin the model, watch [#4181](https://github.com/openai/codex/issues/4181)) and the lack of a per-call "disable all built-ins" toggle (mitigated by sandbox + MCP-only allowlist).

---

## Goose (`block/goose`)

### Basics

- **Repo:** `github.com/block/goose` (recently brought under the Linux Foundation's Agentic AI Foundation umbrella; mirror at `aaif-goose/goose`).
- **License:** Apache-2.0 — compatible with Evolving's license.
- **Language:** Rust core; TS/Electron desktop UI.
- **Stars / momentum:** ~43k. Active daily, 130+ releases. The Linux Foundation move is a maturity *plus* for embedding decisions.
- **Maintainer:** Block (formerly Square) plus an LF-governed contributor pool.
- **Last release surveyed:** v1.32.0, 2026-04-23.
- **Public production users:** Block engineering (creator), broad open-source adoption; cited as a reference ACP implementation alongside Zed and JetBrains.

### Install + invocation

- `brew install block-goose-cli` (Homebrew core), or use the AAIF download script. Single static binary.
- Two headless paths:
    1. **`goose run -t "<prompt>"`** — one-shot, exits at task completion. Simpler.
    2. **`goose acp`** — long-lived process speaking [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) over stdio JSON-RPC. (`goose serve` is the HTTP/WebSocket variant and takes `--host`/`--port`.) The Evolving orchestrator becomes an ACP *client* (via `@agentclientprotocol/sdk`) and creates one *session* per phase. Spawning a session is a JSON-RPC call, not a process fork — three sessions per Evolving cycle (Scout/Worker/Gatekeeper) reuse one Goose subprocess.
- **No in-process Rust → Node binding.** The `agent-client-protocol` crate is Rust-only; Node consumers always go through subprocess + JSON-RPC.
- **Auth:** provider API keys via `~/.config/goose/config.yaml` or the corresponding env vars.

### Output for programmatic consumption

- `goose run` prints the agent's final message to stdout; structured event log goes to a per-session JSONL file under Goose's state directory (resolves per-OS — run `goose info` for the path on your platform).
- `goose acp` over ACP is the structured surface: typed `session/update` notifications stream tool calls, intermediate messages, and a final `agent_message`. JSON-RPC `requestPermission` round-trips back to the *client* before any flagged tool call — **this is the per-call hook Evolving wants**, and it lives in TS code, not config.
- **No native `--output-schema` mode.** The Gatekeeper's Zod-typed verdict has to be obtained the way the Claude Code backend does it today: prompt-engineered JSON in the final `agent_message`, schema-validated by the orchestrator with one retry on failure.
- Token usage is exposed per session via ACP's `session/update` events (cached + uncached input + output).

### Tool injection

- **Extensions over MCP.** Goose's "extension" system is an MCP layer — both stdio and HTTP MCP servers are supported. A Goose adapter that wanted to inject orchestrator-owned tools could expose them via an in-process MCP server (no current adapter does this; see [ADR 018](./decisions/018-adapters-bring-their-own-tools.md)).
- **Per-session extension list.** ACP's `session/new` accepts the extensions to enable for that session, so Worker can have read+write tools while Gatekeeper has read-only — without rewriting global config between phases.
- **Built-in extensions** ship enabled by default (developer extension: shell/file-edit/text-editor). To honor [ADR 006](./decisions/006-runtime-adapter.md), the adapter creates each session with `extensions: ["evolving-mcp"]` and explicitly excludes built-ins.
- **Per-call validation hook:** yes, via ACP `requestPermission` — the client (Evolving) can intercept any tool call before execution and approve/deny. Stronger than Codex's approval mode, which gates only sandbox violations.

### Per-session scope control

- ACP sessions accept a per-session working directory and per-session extension list.
- Path scoping: enforced inside Evolving's MCP tool layer as today; Goose itself has no built-in path-scoping concept.
- Worktree-friendly: yes — point the session at the worktree path and the MCP server at the same.

### Provider coverage

15+ providers: Anthropic, OpenAI, Google (Gemini + Vertex), Bedrock, Azure, Ollama, OpenRouter, Groq, Databricks, Together, Fireworks, plus local OSS. Per-session model selection via ACP.

### Resource footprint

- Cold start: ~200–500 ms for `goose acp` (Rust binary).
- RAM: ~80–150 MB at idle for the server; sessions add modest per-session overhead (conversation context).
- Binary: ~30–60 MB.

### Headless reliability

- ACP is the protocol that Zed / JetBrains use to drive Goose — battle-tested, not a bolt-on.
- `goose run` is a thinner one-shot surface; for Evolving's three-phases-per-cycle pattern, `goose acp` is the right shape.
- Schema-drift risk: low for ACP itself (a published, multi-implementer protocol); medium for Goose's session-update payload shape (track release notes).
- Maintainer attitude: actively positive toward third-party orchestration — ACP exists precisely for this use case.

### Adapter sketch

The adapter spawns one `goose acp` subprocess for the whole Evolving run and creates a fresh ACP session per phase. Sketch is intentionally schematic — the actual `@agentclientprotocol/sdk` shape (verified at v0.20.0) is `ClientSideConnection(toClient, stream)` where the `Client` you pass via `toClient` implements `requestPermission` and `sessionUpdate`. Streaming output arrives via `sessionUpdate` notifications, not as an iterator on a returned session object; the prompt API is `conn.prompt({ sessionId, prompt: [...] })` returning a single `PromptResponse`.

```ts
import { spawn, type ChildProcess } from "node:child_process";
import { ClientSideConnection, type Agent, type Client } from "@agentclientprotocol/sdk";

// One Goose subprocess per Evolving run; one ACP session per phase.
// IMPORTANT: invoke `goose acp` (stdio ACP), NOT `goose serve` (HTTP/WebSocket).
export function createGooseRuntime(opts: { mcpServerCommand: string[]; model: string }): AgentRuntime {
  let server: ChildProcess | null = null;
  let conn: ClientSideConnection | null = null;

  return {
    async run({ systemPrompt, input, tools, timeoutMs, workingDir }) {
      if (!server) {
        server = spawn("goose", ["acp"], { stdio: ["pipe", "pipe", "inherit"] });
      }

      // Per-session usage accumulator + final text — populated by sessionUpdate.
      const collected = { finalText: "", totalTokens: 0 };

      if (!conn) {
        conn = new ClientSideConnection(
          (_agent: Agent): Client => ({
            // Per-call host validation — the standout Goose feature for Evolving.
            requestPermission: async (params) => hostValidate(params),
            // Streaming notifications: agent text, tool calls, usage.
            sessionUpdate: async (params) => collectUpdate(params, collected),
          }),
          { stdin: server.stdin!, stdout: server.stdout! },
        );
        await conn.initialize({ /* ACP init params */ });
      }

      const { sessionId } = await conn.newSession({
        cwd: workingDir,
        // Evolving's tools served as an MCP server. Omitting Goose's `--with-builtin`
        // flag at the `goose acp` level keeps built-ins disabled (ADR 006).
        mcpServers: [{ name: "evolving", command: opts.mcpServerCommand[0], args: opts.mcpServerCommand.slice(1) }],
      });

      // Per-session model selection is via the `unstable_setSessionModel` request.
      // System prompt is conventionally prepended to the first user message —
      // ACP's NewSessionRequest has no systemPrompt field.
      await conn.unstable_setSessionModel({ sessionId, modelId: opts.model });
      const composedInput = `${systemPrompt}\n\n---\n\n${input}`;

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      const start = performance.now();

      try {
        const res = await conn.prompt({ sessionId, prompt: [{ type: "text", text: composedInput }] });
        clearTimeout(timer);
        const durationMs = performance.now() - start;
        if (res.stopReason === "max_turns") {
          return { output: collected.finalText, tokensUsed: collected.totalTokens, durationMs, status: "error" };
        }
        return { output: collected.finalText, tokensUsed: collected.totalTokens, durationMs, status: "ok" };
      } catch (err) {
        clearTimeout(timer);
        const durationMs = performance.now() - start;
        if (ac.signal.aborted) return { output: "", tokensUsed: collected.totalTokens, durationMs, status: "timeout" };
        return { output: (err as Error).message, tokensUsed: collected.totalTokens, durationMs, status: "error" };
      }
    },
  };
}
```

### Verdict for Evolving: **doable; the standout feature is the per-call permission hook.**

Goose maps cleanly onto Evolving's interface and adds something none of the other CLI subagents do: a typed JSON-RPC callback into host code on every flagged tool call (`requestPermission`), enabling per-call validation that lives in TS rather than per-extension config. The two real costs are (a) managing the `goose serve` subprocess lifecycle across the run (one process, many sessions), and (b) the missing native `--output-schema` mode — Gatekeeper falls back to prompt-engineered JSON + orchestrator-side validation, the same pattern the `claude-code` backend already uses.

---

## Pick-one summary

Of the two surveyed candidates, the choice depends on which axis matters more:

- **Pick Codex CLI** if structured-output reliability and OS-level sandboxing are the priorities. `--output-schema` server-side validation is the strongest typed-output story available.
- **Pick Goose** if multi-provider OSS reach and per-call host validation matter more than schema enforcement. ACP `requestPermission` is uniquely powerful for Evolving's safety model, and the Linux Foundation move makes it the safer long-term bet on neutrality.

Both are real options once a third adapter is wanted. Crush stays out until [#1034](https://github.com/charmbracelet/crush/issues/1034) ships.
