/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Three
 * adapter modules ship under `./adapters/`: `claude-code` (spawns the
 * `claude` CLI per phase, driving it via stream-json on stdin/stdout
 * with per-role inline `--settings` JSON), `ai-sdk` (in-process call to
 * AI SDK v6's `generateText` with an empty `ToolSet`; hidden from
 * `evolving init`'s interactive picker), and `codex` (spawns
 * `codex exec --json` per phase with per-role `--sandbox` flags).
 *
 * This module is the public surface: it re-exports each adapter's
 * creator and the shared types, and owns the {@link runtimeFromConfig}
 * dispatcher that selects an adapter from `.evolving/config.json`.
 * Per-adapter implementation detail lives in the corresponding file
 * under `./adapters/`.
 *
 * **Per-role scope is the adapter's responsibility, not the orchestrator's.**
 * `claude-code` emits per-role inline `--settings` JSON gating reads, writes,
 * shell, and network at the kernel + permission layers; `codex` flips
 * `--sandbox=read-only|workspace-write` per role; `ai-sdk` runs without
 * tool calls. The orchestrator passes the role through `AgentRunOptions`
 * and lets each adapter map it to its host's confinement primitives. Per
 * [ADR 019](../../wiki/decisions/019-claude-code-sandbox-supersedes-runcommand.md).
 *
 * **Streaming.** `claude-code` and `codex` parse JSONL event streams from
 * the subprocess line-by-line — claude-code also tracks event arrival
 * timestamps for stall detection. `ai-sdk` is a single `generateText`
 * Promise resolution with no intermediate event channel.
 */

import type { Config } from "../schema/config.js";
import { createAiSdkRuntime } from "./adapters/ai-sdk.js";
import { createClaudeCodeRuntime, type SpawnFn } from "./adapters/claude-code.js";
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
  type ClaudeCodeRuntimeOptions,
  createClaudeCodeRuntime,
  // Renamed at re-export to avoid a collision with the codex adapter's
  // `SpawnFn` (same shape, different binary).
  type SpawnFn as ClaudeCodeSpawnFn,
} from "./adapters/claude-code.js";
export {
  type CodexRuntimeOptions,
  createCodexRuntime,
  type SpawnFn,
} from "./adapters/codex.js";
export type { AgentResult, AgentRole, AgentRunOptions, AgentRuntime } from "./types.js";

/**
 * Optional per-backend test seams threaded into adapter constructors by
 * {@link runtimeFromConfig}. Production callers omit this argument; tests
 * pass a fake `claudeCodeSpawn` so the dispatcher's threading of
 * `allowedDomains` can be observed without a real `claude` binary on PATH.
 *
 * The seams are deliberately narrow — only the spawn injection points the
 * existing adapter constructors already expose. Adding a knob here is
 * cheaper than module-mocking `./adapters/claude-code.js` (process-global
 * + leaky across test files) and avoids inventing parallel construction
 * APIs the dispatcher would have to maintain.
 */
export interface RuntimeFromConfigOverrides {
  /** Replace the claude-code adapter's `spawn` seam. */
  claudeCodeSpawn?: SpawnFn;
}

/**
 * Construct the right `AgentRuntime` for the configured backend. Called once
 * per `evolving run` invocation; the returned runtime is reused across every
 * cycle's three phases.
 *
 * Note: for `backend: "ai-sdk"`, construction resolves the model id to a
 * provider package (failing fast on an unknown prefix) but does not validate
 * the provider's API key (e.g. `DEEPSEEK_API_KEY`). A missing key surfaces
 * as a `cycle 1: discard` with the auth error in the log — caught by the
 * adapter's try/catch around `generateText`.
 */
export function runtimeFromConfig(
  config: Config,
  overrides: RuntimeFromConfigOverrides = {},
): AgentRuntime {
  return runtimeForBackend(config.runtime, overrides);
}

/**
 * Construct an `AgentRuntime` from a bare `runtime` block, without a
 * surrounding {@link Config}. {@link runtimeFromConfig} delegates here for
 * the cycle loop; `evolving init`'s onboarding agent calls it directly,
 * since at init time the config does not exist yet (it is what init is
 * building). Single source of truth for backend → adapter dispatch.
 */
export function runtimeForBackend(
  r: Config["runtime"],
  overrides: RuntimeFromConfigOverrides = {},
): AgentRuntime {
  // Exhaustiveness check — if a third backend lands in the config schema
  // and nobody updates this switch, TS fails compile here via the
  // `const _exhaustive: never` pattern used elsewhere in `src/cli.ts`. The
  // tests cover every reachable arm + a synthetic "totally-not-a-backend"
  // exercising the defensive throw, so the per-file coverage floor holds.
  switch (r.backend) {
    case "claude-code":
      // Per-cycle `logPath` is threaded through `AgentRunOptions` (set only
      // for the retrospector role by `runAgent`), not through the
      // constructor — so the dispatcher only owns the `allowedDomains` knob.
      return createClaudeCodeRuntime({
        allowedDomains: r.allowedDomains ?? ["api.anthropic.com"],
        spawnFn: overrides.claudeCodeSpawn,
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
