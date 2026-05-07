/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Three
 * adapter modules ship under `./adapters/`: `claude-cli` (drives a Claude
 * Code subprocess via the Claude Agent SDK), `ai-sdk` (in-process AI SDK
 * call against a provider's native API), and `codex` (drives the OpenAI
 * Codex CLI as a subprocess via `codex exec --json`).
 *
 * This module is the public surface: it re-exports the shared types and
 * each adapter's creator, and owns the {@link runtimeFromConfig} dispatcher
 * that selects an adapter from `evolving.config.json`. Per-adapter
 * implementation detail lives in the corresponding file under `./adapters/`.
 *
 * **Tool palette discipline.** `claude-cli` and `ai-sdk` disable any host
 * built-in tools and surface only Evolving's `Tool<T>[]` — Claude CLI via
 * `mcpServers` + `tools: []`, AI SDK via the explicit `tools` parameter
 * (the SDK has no built-ins to disable). Per
 * [ADR 006](../../wiki/decisions/006-runtime-adapter.md). The `codex`
 * adapter takes the opposite path: codex brings its own tool palette
 * (shell + edit) and OS-level sandbox (Seatbelt / Landlock), and the
 * adapter does not inject Evolving's `Tool<T>[]`. Per
 * [ADR 018](../../wiki/decisions/018-adapters-bring-their-own-tools.md).
 *
 * **Streaming.** `claude-cli` and `ai-sdk` defer intermediate-event
 * parsing and return only the final aggregate result, per
 * [ADR 007](../../wiki/decisions/007-defer-streaming-and-loop-detector.md).
 * The `codex` adapter consumes its JSONL event stream line-by-line to
 * extract the final `agent_message` and per-turn token usage, but does
 * not surface intermediate events to the orchestrator either.
 */

import type { Config } from "../schema/config.js";
import { createAiSdkRuntime } from "./adapters/ai-sdk.js";
import { createClaudeCliRuntime, type SpawnFn } from "./adapters/claude-cli.js";
import { createCodexRuntime } from "./adapters/codex.js";
import type { AgentRuntime } from "./types.js";

export {
  type AiSdkRuntimeOptions,
  createAiSdkRuntime,
  type GenerateTextFn,
  providerEnvVarFor,
  resolveModel,
  UnknownProviderError,
} from "./adapters/ai-sdk.js";
export {
  type ClaudeCliRuntimeOptions,
  createClaudeCliRuntime,
  // Renamed at re-export to avoid a collision with the codex adapter's
  // `SpawnFn` (same shape, different binary).
  type SpawnFn as ClaudeCliSpawnFn,
} from "./adapters/claude-cli.js";
export {
  type CodexRuntimeOptions,
  createCodexRuntime,
  type SpawnFn,
} from "./adapters/codex.js";
export type { AgentResult, AgentRole, AgentRunOptions, AgentRuntime } from "./types.js";

/**
 * Optional per-backend test seams threaded into adapter constructors by
 * {@link runtimeFromConfig}. Production callers omit this argument; tests
 * pass a fake `claudeCliSpawn` so the dispatcher's threading of
 * `allowedDomains` can be observed without a real `claude` binary on PATH.
 *
 * The seams are deliberately narrow — only the spawn injection points the
 * existing adapter constructors already expose. Adding a knob here is
 * cheaper than module-mocking `./adapters/claude-cli.js` (process-global
 * + leaky across test files) and avoids inventing parallel construction
 * APIs the dispatcher would have to maintain.
 */
export interface RuntimeFromConfigOverrides {
  /** Replace the claude-cli adapter's `spawn` seam. */
  claudeCliSpawn?: SpawnFn;
}

/**
 * Construct the right `AgentRuntime` for the configured backend. Called once
 * per `evolving run` invocation; the returned runtime is reused across every
 * cycle's three phases.
 *
 * Note: for `backend: "ai-sdk"`, construction resolves the model id to a
 * provider package (failing fast on an unknown prefix) but does not validate
 * the provider's API key (e.g. `DEEPSEEK_API_KEY`). A missing key surfaces
 * as a `cycle 1: crash` with the auth error in the log — caught by the
 * adapter's try/catch around `generateText`.
 */
export function runtimeFromConfig(
  config: Config,
  overrides: RuntimeFromConfigOverrides = {},
): AgentRuntime {
  const r = config.runtime;
  // Exhaustiveness check — if a third backend lands in the config schema
  // and nobody updates this switch, TS fails compile here via the
  // `const _exhaustive: never` pattern used elsewhere in `src/cli.ts`. The
  // tests cover every reachable arm + a synthetic "totally-not-a-backend"
  // exercising the defensive throw, so the per-file coverage floor holds.
  switch (r.backend) {
    case "claude-cli":
      // Per-cycle `logPath` is threaded through `AgentRunOptions` (set only
      // for the retrospector role by `runAgent`), not through the
      // constructor — so the dispatcher only owns the `allowedDomains` knob.
      return createClaudeCliRuntime({
        allowedDomains: r.allowedDomains ?? ["api.anthropic.com"],
        spawnFn: overrides.claudeCliSpawn,
      });
    case "ai-sdk":
      return createAiSdkRuntime({ model: r.model, maxSteps: r.maxSteps });
    case "codex":
      return createCodexRuntime({ model: r.model });
    default: {
      const _exhaustive: never = r;
      throw new Error(`unknown runtime backend: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
