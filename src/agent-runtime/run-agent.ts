/**
 * Orchestrator-side wrapper around `AgentRuntime.run`. Adds the
 * per-cycle plumbing the runtime deliberately doesn't own:
 *
 *   1. **System-prompt assembly.** Prepends the spec §14 shared preamble
 *      (project goal, cycle orientation, autonomy framing, output JSON
 *      Schema) to the human-edited role prompt file. The runtime sees a
 *      single fully-assembled string.
 *   2. **Schema validation.** Parses the agent's `output` string against
 *      the role's Zod schema from `src/schema/agent-output.ts`. The
 *      runtime returns raw output; this layer makes it typed.
 *   3. **One-shot retry on malformed output.** Per spec §1: invalid →
 *      feed the Zod error back as the next user message; second failure
 *      crashes the cycle (returned here as `kind: "schema-failed"`).
 *   4. **Per-phase timeout.** Translates `runtime.timeBudget.<phase>`
 *      from minutes to ms when calling the runtime.
 *
 * Tool palette selection is no longer an orchestrator concern: per ADR 019
 * the adapter chooses tools from its host based on the run's `role`. The
 * orchestrator still threads `logPath` through `RunAgentBase` because
 * the Retrospector's `logPath` is consumed by the claude-code adapter to
 * widen `sandbox.filesystem.allowRead`.
 *
 * The orchestrator (run-cycle) calls `runAgent({ role, ... })` and
 * branches on the discriminated result: `kind: "ok"` carries the
 * parsed structured output; anything else maps to a crash phase.
 */

import { join } from "node:path";
import type { z } from "zod";
import type { SandboxManager } from "../sandbox/manager.js";
import {
  type GatekeeperOutput,
  gatekeeperOutput,
  gatekeeperOutputJsonSchema,
  type PrWriterOutput,
  prWriterOutput,
  prWriterOutputJsonSchema,
  type RetrospectorOutput,
  retrospectorOutput,
  retrospectorOutputJsonSchema,
  type ScoutOutput,
  scoutOutput,
  scoutOutputJsonSchema,
  type WorkerOutput,
  workerOutput,
  workerOutputJsonSchema,
} from "../schema/agent-output.js";
import type { Config } from "../schema/config.js";
import { errorMessage } from "../util/errors.js";
import { OUTPUT_JSON_ONLY_INSTRUCTION } from "./default-prompts.js";
import type { AgentRuntime, AgentResult as RuntimeResult } from "./runtime.js";
import type { AgentActivityEvent, AgentRole } from "./types.js";

export interface PreambleContext {
  cycleNumber: number;
  /**
   * Role-appropriate history context per spec §14. The caller is
   * responsible for picking the right shape for the role:
   *   - Scout: full history summary from `summarizeHistory()` (spec §8).
   *   - Worker / Gatekeeper: cycle-local context (e.g., baseline test
   *     results, current task) — the per-cycle history is in the system
   *     prompt only as orientation, not as the operative input.
   * This module passes the string through verbatim; it does no further
   * formatting.
   */
  historySummary: string;
}

export interface RunAgentBase {
  runtime: AgentRuntime;
  config: Config;
  /** Contents of `.evolving/prompts/<role>.md`, keyed by role. */
  rolePrompts: Record<AgentRole, string>;
  /**
   * Absolute path to the per-run `evolving.log.jsonl`. The claude-code adapter
   * widens `sandbox.filesystem.allowRead` to include this path when the role
   * is `retrospector`; other roles ignore it (see `runAgent` for the gating).
   */
  logPath: string;
  /**
   * Absolute path to the shared, run-independent skills root
   * (`.evolving/skills/`). Optional so tests and off-pipeline callers can
   * omit it. `runAgent` derives the per-phase subdir (`<root>/<role>`) for
   * the in-pipeline phases only and forwards it to the runtime as
   * {@link AgentRunOptions.skillsDir}; adapters map it to their native
   * skill-discovery mechanism. The system prompt is never widened from it.
   */
  skillsBaseDir?: string;
  workingDir: string;
  preamble: PreambleContext;
  /**
   * Sandbox manager for orchestrator-side spawns (ADR 017). Carried on
   * `RunAgentBase` so callers can thread it without per-role plumbing;
   * the runtime path itself no longer consumes it after ADR 019's
   * soft-retirement of the orchestrator-owned tool palette.
   */
  sandbox?: SandboxManager;
  /**
   * Forwarded verbatim to the runtime as {@link AgentActivityEvent}-shaped
   * progress events. Carried on `RunAgentBase` so `runCycle` plumbs it
   * once and all four role helpers (Scout / Worker / Gatekeeper /
   * Retrospector) thread it without per-role argument changes. The CLI
   * uses it to print inline "what is the agent doing" lines under each
   * phase header.
   */
  onActivity?: (event: AgentActivityEvent) => void;
  /**
   * Optional caller-owned AbortSignal. Forwarded verbatim into every
   * `runtime.run(...)` call (first attempt + schema-retry, if any). Carried
   * on `RunAgentBase` so `runCycle` plumbs it once and all four role helpers
   * (Scout / Worker / Gatekeeper / Retrospector) thread it without per-role
   * argument changes. When the signal fires, the adapter returns
   * `status: "aborted"` and `runAgent` surfaces it as `{ kind: "aborted" }`
   * — no schema-retry, no remapping to `error`.
   */
  signal?: AbortSignal;
}

export interface RunAgentParams<TOutput> extends RunAgentBase {
  role: AgentRole;
  /** Role-specific input text — already formatted by the orchestrator. */
  input: string;
  /** Zod schema validating the agent's structured output. */
  schema: z.ZodType<TOutput>;
  /** JSON Schema for prompt injection (matches `schema`). */
  jsonSchema: unknown;
}

export type RunAgentResult<TOutput> =
  | { kind: "ok"; output: TOutput; rawOutput: string; tokensUsed: number; durationMs: number }
  | {
      kind: "schema-failed";
      rawOutput: string;
      zodError: string;
      tokensUsed: number;
      durationMs: number;
    }
  | {
      kind: "runtime-failed";
      rawOutput: string;
      runtimeStatus: "stalled" | "timeout" | "error";
      tokensUsed: number;
      durationMs: number;
      /**
       * Set when the first call returned a schema-malformed result and
       * the retry then hit a runtime failure. Preserves the original
       * Zod / JSON-parse error so the cycle log can attribute the
       * crash to "agent emitted bad output then runtime failed,"
       * not just "runtime failed."
       */
      previousSchemaError?: string;
    }
  | {
      /**
       * The caller-supplied `signal` fired before (or during) the run. Distinct
       * from `runtime-failed` so the orchestrator can short-circuit the cycle
       * cleanly — abort is "user requested stop", not "transient error worth
       * surfacing as a crash". The cycle does NOT retry an aborted run.
       *
       * `tokensUsed` / `durationMs` are best-effort accounting from whichever
       * runtime call(s) ran before the abort fired; zero when the signal was
       * already aborted on entry.
       */
      kind: "aborted";
      rawOutput: string;
      tokensUsed: number;
      durationMs: number;
    };

/**
 * Convenience wrappers. Each picks the right schema + role and lets the
 * orchestrator stay schema-agnostic.
 */
export function runScout(base: RunAgentBase, input: string): Promise<RunAgentResult<ScoutOutput>> {
  return runAgent({
    ...base,
    role: "scout",
    input,
    schema: scoutOutput,
    jsonSchema: scoutOutputJsonSchema,
  });
}

export function runWorker(
  base: RunAgentBase,
  input: string,
): Promise<RunAgentResult<WorkerOutput>> {
  return runAgent({
    ...base,
    role: "worker",
    input,
    schema: workerOutput,
    jsonSchema: workerOutputJsonSchema,
  });
}

export function runGatekeeper(
  base: RunAgentBase,
  input: string,
): Promise<RunAgentResult<GatekeeperOutput>> {
  return runAgent({
    ...base,
    role: "gatekeeper",
    input,
    schema: gatekeeperOutput,
    jsonSchema: gatekeeperOutputJsonSchema,
  });
}

export function runRetrospector(
  base: RunAgentBase,
  input: string,
): Promise<RunAgentResult<RetrospectorOutput>> {
  return runAgent({
    ...base,
    role: "retrospector",
    input,
    schema: retrospectorOutput,
    jsonSchema: retrospectorOutputJsonSchema,
  });
}

/**
 * Off-pipeline convenience wrapper for the PR-writer role (spec §13). The
 * orchestrator (`evolving pr`) invokes this once per run to produce a
 * `{title, body}` pair from the cycle commit list and a diff summary; the
 * structured result is then forwarded to `gh pr create`.
 *
 * Like `runRetrospector`, the PR writer runs outside the cycle loop, so the
 * shared preamble's `cycleNumber` carries no operational meaning — the CLI
 * passes `cycleNumber: 0` and a synthesized history summary describing the
 * commit list. The preamble's autonomy framing and JSON-Schema injection
 * still apply.
 */
export function runPrWriter(
  base: RunAgentBase,
  input: string,
): Promise<RunAgentResult<PrWriterOutput>> {
  return runAgent({
    ...base,
    role: "pr-writer",
    input,
    schema: prWriterOutput,
    jsonSchema: prWriterOutputJsonSchema,
  });
}

export async function runAgent<TOutput>(
  params: RunAgentParams<TOutput>,
): Promise<RunAgentResult<TOutput>> {
  const systemPrompt = assembleSystemPrompt(params);
  const timeoutMs = phaseTimeoutMs(params.role, params.config);

  // Only the Retrospector reads the cycle log; gating the field by role
  // keeps Scout/Worker/Gatekeeper sandboxes from gaining read access to
  // a path they have no business touching. The claude-code adapter
  // widens `sandbox.filesystem.allowRead` to include this path; other
  // adapters ignore the field. ADR 019.
  const logPath = params.role === "retrospector" ? params.logPath : undefined;

  // Per-phase skills directory. Skills attach to the three in-pipeline phases
  // only — the off-pipeline Retrospector / PR-writer get none. The path is
  // derived purely (no filesystem touch here); the adapter is responsible for
  // checking existence and enumerating skills. See `wiki/skills.md`.
  const skillsDir = skillsDirForRole(params.role, params.skillsBaseDir);

  // Pre-flight check: if the caller already aborted before we even tried,
  // skip the runtime entirely. The adapter would otherwise spawn a child
  // just to kill it; this is the obvious shortcut.
  if (params.signal?.aborted) {
    return {
      kind: "aborted",
      rawOutput: "",
      tokensUsed: 0,
      durationMs: 0,
    };
  }

  // First attempt.
  const first = await params.runtime.run({
    systemPrompt,
    input: params.input,
    timeoutMs,
    workingDir: params.workingDir,
    role: params.role,
    logPath,
    skillsDir,
    onActivity: params.onActivity,
    signal: params.signal,
  });
  if (first.status === "aborted") {
    // Caller-cancellation never retries — the user asked us to stop, not
    // to try again. Surface the raw output (likely empty) and accounting
    // from the partial run.
    return {
      kind: "aborted",
      rawOutput: first.output,
      tokensUsed: first.tokensUsed,
      durationMs: first.durationMs,
    };
  }
  if (first.status !== "ok") return runtimeFailed(first);

  const firstParse = parseOutput(first.output, params.schema);
  if (firstParse.ok) {
    return {
      kind: "ok",
      output: firstParse.value,
      rawOutput: first.output,
      tokensUsed: first.tokensUsed,
      durationMs: first.durationMs,
    };
  }

  // One-shot retry — feed the Zod error back as a follow-up user message.
  // The runtime is stateless per call, so we reconstruct the prior context.
  // Skip the retry if the caller aborted between the first call and now;
  // also skip if the signal is already aborted (a slow first call may have
  // returned `ok` after the abort fired, in which case we still honor the
  // cancellation rather than queue another runtime call).
  if (params.signal?.aborted) {
    return {
      kind: "aborted",
      rawOutput: first.output,
      tokensUsed: first.tokensUsed,
      durationMs: first.durationMs,
    };
  }
  const retryInput = composeRetryInput(params.input, first.output, firstParse.error);
  const retry = await params.runtime.run({
    systemPrompt,
    input: retryInput,
    timeoutMs,
    workingDir: params.workingDir,
    role: params.role,
    logPath,
    skillsDir,
    onActivity: params.onActivity,
    signal: params.signal,
  });
  const totalTokens = first.tokensUsed + retry.tokensUsed;
  const totalDuration = first.durationMs + retry.durationMs;

  if (retry.status === "aborted") {
    return {
      kind: "aborted",
      rawOutput: retry.output,
      tokensUsed: totalTokens,
      durationMs: totalDuration,
    };
  }
  if (retry.status !== "ok") {
    // Preserve the first-attempt schema error — the retry runtime-fail isn't
    // the root cause; the agent already produced bad output once and only
    // got a chance to retry because of that.
    return {
      kind: "runtime-failed",
      rawOutput: retry.output,
      runtimeStatus: mapRuntimeStatus(retry.status),
      tokensUsed: totalTokens,
      durationMs: totalDuration,
      previousSchemaError: firstParse.error,
    };
  }
  const retryParse = parseOutput(retry.output, params.schema);
  if (retryParse.ok) {
    return {
      kind: "ok",
      output: retryParse.value,
      rawOutput: retry.output,
      tokensUsed: totalTokens,
      durationMs: totalDuration,
    };
  }
  return {
    kind: "schema-failed",
    rawOutput: retry.output,
    zodError: retryParse.error,
    tokensUsed: totalTokens,
    durationMs: totalDuration,
  };
}

/**
 * The phases skills attach to. Only the three in-pipeline roles get a skills
 * directory; the off-pipeline Retrospector / PR-writer never do. See `wiki/skills.md`.
 */
const SKILL_PHASES: ReadonlySet<AgentRole> = new Set(["scout", "worker", "gatekeeper"]);

/**
 * Resolve the per-phase skills directory for a role. Returns the absolute
 * `<base>/<role>` path for in-pipeline phases when a skills root is
 * configured, else `undefined`. Pure — existence and skill enumeration are
 * the adapter's job (the codex adapter must `readdir` the dir regardless).
 */
function skillsDirForRole(role: AgentRole, baseDir: string | undefined): string | undefined {
  if (baseDir === undefined || !SKILL_PHASES.has(role)) return undefined;
  return join(baseDir, role);
}

function assembleSystemPrompt<TOutput>(params: RunAgentParams<TOutput>): string {
  const goalSection = `## Project goal\n\n${params.config.goal}`;
  const cycleSection = [
    "## Cycle orientation",
    "",
    `Current cycle: ${params.preamble.cycleNumber}`,
    "",
    "Recent history:",
    params.preamble.historySummary || "(no prior cycles)",
  ].join("\n");
  const autonomySection = [
    "## Autonomy",
    "",
    "You are operating inside evolving's cycle loop. The orchestrator runs you, validates",
    "your output against a schema, and moves on. You are fully autonomous; no human will",
    "answer questions during your turn.",
  ].join("\n");
  const schemaSection = [
    "## Output schema (JSON Schema — your structured output must validate against this)",
    "",
    "```json",
    JSON.stringify(params.jsonSchema, null, 2),
    "```",
    "",
    OUTPUT_JSON_ONLY_INSTRUCTION,
  ].join("\n");
  const rolePrompt = params.rolePrompts[params.role];
  return [goalSection, cycleSection, autonomySection, schemaSection, rolePrompt].join("\n\n");
}

function phaseTimeoutMs(role: AgentRole, config: Config): number {
  const minute = 60_000;
  switch (role) {
    case "scout":
    case "worker":
    case "gatekeeper":
      return config.runtime.timeBudget[role] * minute;
    case "retrospector":
    case "pr-writer":
      // Off-pipeline; budget ourselves the worker timeout as a generous upper bound.
      return config.runtime.timeBudget.worker * minute;
  }
}

export interface ParseOk<T> {
  ok: true;
  value: T;
}
export interface ParseFail {
  ok: false;
  error: string;
}

type CandidateResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "parse" | "schema"; error: string };

function tryParseCandidate<T>(candidate: string, schema: z.ZodType<T>): CandidateResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      kind: "parse",
      error: `output was not valid JSON: ${errorMessage(err)}`,
    };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, kind: "schema", error: zodErrorToString(parsed.error) };
}

/**
 * Robustly extract a schema-valid structured object from an agent's raw
 * text output: try the whole fence-stripped output first, then fall back
 * to balanced `{...}` objects embedded in prose (last one first, since
 * agents put the corrected object last). Exported so off-pipeline callers
 * that drive the runtime directly (e.g. `evolving init`'s onboarding agent,
 * which runs before a `Config` exists and so can't use `runAgent`) share
 * the exact same parse contract instead of reimplementing it.
 */
export function parseOutput<T>(raw: string, schema: z.ZodType<T>): ParseOk<T> | ParseFail {
  // Agents are asked to emit JSON, but they routinely narrate around it
  // ("The work is committed. Re-emitting as valid JSON: ...") — especially
  // on the schema-retry turn. Try the whole (fence-stripped) output first,
  // then fall back to extracting balanced `{...}` objects embedded in prose,
  // last one first since agents put the final/corrected object last. The
  // schema check is the safety net: a wrongly-extracted candidate just fails
  // validation and we move to the next, never to a wrong `ok`.
  const trimmed = raw.trim();
  const [primary, ...rest] = jsonCandidates(trimmed);
  const primaryResult = tryParseCandidate(primary, schema);
  if (primaryResult.ok) return { ok: true, value: primaryResult.value };

  // Prefer a schema error over a JSON-parse error in the failure message: if
  // any candidate parsed as JSON, the agent's real problem is the schema, and
  // that error is the actionable one to feed back on the single retry. The
  // primary candidate always exists, so its error is the guaranteed fallback.
  let schemaError = primaryResult.kind === "schema" ? primaryResult.error : undefined;
  for (const candidate of rest) {
    const result = tryParseCandidate(candidate, schema);
    if (result.ok) return { ok: true, value: result.value };
    if (result.kind === "schema") schemaError ??= result.error;
  }
  return { ok: false, error: schemaError ?? primaryResult.error };
}

// Candidate JSON strings to try, in priority order: the whole fence-stripped
// output first (the well-behaved case), then any embedded balanced objects
// from last to first. Always returns at least the fence-stripped output.
function jsonCandidates(trimmed: string): [string, ...string[]] {
  const candidates: [string, ...string[]] = [stripCodeFences(trimmed)];
  const objects = balancedJsonObjects(trimmed);
  for (let i = objects.length - 1; i >= 0; i--) {
    const obj = objects[i];
    if (obj !== undefined) candidates.push(obj);
  }
  return candidates;
}

// Extract every top-level brace-balanced `{...}` substring, respecting string
// literals so braces inside quoted text don't throw off the depth count.
function balancedJsonObjects(s: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        results.push(s.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

function stripCodeFences(s: string): string {
  // Match ```json ... ``` or ``` ... ``` wrapping.
  const m = s.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i);
  return m?.[1] ?? s;
}

function zodErrorToString(err: z.ZodError): string {
  return err.issues
    .map((i) => `${i.path.length ? i.path.join(".") : "<root>"}: ${i.message}`)
    .join("; ");
}

export function composeRetryInput(originalInput: string, badOutput: string, error: string): string {
  // The error string covers both `JSON.parse` failures ("output was not valid
  // JSON: ...") and Zod validation failures ("path: message; ..."), so the
  // intro must be neutral enough to fit either. "did not parse as the required
  // output schema" reads correctly for both.
  return [
    "Your previous response did not parse as the required output schema.",
    "",
    `Parsing error: ${error}`,
    "",
    "Your previous output was:",
    "```",
    badOutput,
    "```",
    "",
    "Please re-emit a corrected response that validates against the schema in your system",
    "prompt. The original task was:",
    "",
    originalInput,
  ].join("\n");
}

function runtimeFailed<TOutput>(r: RuntimeResult): RunAgentResult<TOutput> {
  return {
    kind: "runtime-failed",
    rawOutput: r.output,
    runtimeStatus: mapRuntimeStatus(r.status),
    tokensUsed: r.tokensUsed,
    durationMs: r.durationMs,
  };
}

/**
 * Maps an adapter-level runtime status onto the orchestrator-facing
 * `runtime-failed` status set. Every caller is expected to have already
 * branched on `"ok"` and `"aborted"` before reaching this helper — the
 * `"aborted"` arm is dead code in practice, but we keep it explicit
 * (rather than throwing) so this function stays total over the runtime
 * status union and TypeScript catches any future status that lands in
 * the union without an orchestrator-side handler. Routing a stray abort
 * to `"error"` is a defensive fallback; the dedicated `kind: "aborted"`
 * RunAgentResult is always taken on the real codepath.
 */
function mapRuntimeStatus(
  status: "ok" | "stalled" | "timeout" | "error" | "aborted",
): "stalled" | "timeout" | "error" {
  if (status === "stalled") return "stalled";
  if (status === "timeout") return "timeout";
  return "error";
}
