/**
 * Agent runtime — the pluggable boundary that drives each pipeline phase
 * (Scout, Worker, Gatekeeper, Retrospector) as an agent session. Two
 * adapter modules ship under `./adapters/`: `claude-code` (spawns the
 * `claude` CLI per phase, driving it via stream-json on stdin/stdout
 * with per-role inline `--settings` JSON) and `codex` (spawns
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
 * `--sandbox=read-only|workspace-write` per role. The orchestrator passes
 * the role through `AgentRunOptions` and lets each adapter map it to its
 * host's confinement primitives. Per
 * [ADR 019](../../wiki/decisions/019-claude-code-sandbox-supersedes-runcommand.md).
 *
 * **Streaming.** Both adapters parse JSONL event streams from the
 * subprocess line-by-line — claude-code also tracks event arrival
 * timestamps for stall detection.
 */

import type { Config } from "../schema/config.js";
import { createClaudeCodeRuntime, type SpawnFn } from "./adapters/claude-code.js";
import { createCodexRuntime } from "./adapters/codex.js";
import type { AgentRuntime } from "./types.js";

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
  // Exhaustiveness check — if a new backend lands in the config schema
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
    case "codex":
      return createCodexRuntime({ model: r.model });
    default: {
      const _exhaustive: never = r;
      throw new Error(`unknown runtime backend: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
