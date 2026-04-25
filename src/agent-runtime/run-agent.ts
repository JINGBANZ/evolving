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
 *   4. **Toolset selection.** `buildToolset(role, config, paths)`
 *      materializes the role's palette per spec §3 — Scout/Gatekeeper
 *      read-only, Worker writes, Retrospector log-scoped.
 *   5. **Per-phase timeout.** Translates `runtime.timeBudget.<phase>`
 *      from minutes to ms when calling the runtime.
 *
 * The orchestrator (run-cycle) calls `runAgent({ role, ... })` and
 * branches on the discriminated result: `kind: "ok"` carries the
 * parsed structured output; anything else maps to a crash phase.
 */

import type { z } from "zod";
import {
  type GatekeeperOutput,
  gatekeeperOutput,
  gatekeeperOutputJsonSchema,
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
import type { AgentRuntime, AgentResult as RuntimeResult } from "./runtime.js";
import { type AgentRole, buildToolset, type ToolsetPaths } from "./toolset.js";

export interface PreambleContext {
  cycleNumber: number;
  historySummary: string;
}

export interface RunAgentBase {
  runtime: AgentRuntime;
  config: Config;
  /** Contents of `.evolving/prompts/<role>.md`, keyed by role. */
  rolePrompts: Record<AgentRole, string>;
  toolsetPaths: ToolsetPaths;
  workingDir: string;
  preamble: PreambleContext;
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
      runtimeStatus: "timeout" | "error";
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

export async function runAgent<TOutput>(
  params: RunAgentParams<TOutput>,
): Promise<RunAgentResult<TOutput>> {
  const tools = buildToolset(params.role, params.config, params.toolsetPaths);
  const systemPrompt = assembleSystemPrompt(params);
  const timeoutMs = phaseTimeoutMs(params.role, params.config);

  // First attempt.
  const first = await params.runtime.run({
    systemPrompt,
    input: params.input,
    tools,
    timeoutMs,
    workingDir: params.workingDir,
  });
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
  const retryInput = composeRetryInput(params.input, first.output, firstParse.error);
  const retry = await params.runtime.run({
    systemPrompt,
    input: retryInput,
    tools,
    timeoutMs,
    workingDir: params.workingDir,
  });
  const totalTokens = first.tokensUsed + retry.tokensUsed;
  const totalDuration = first.durationMs + retry.durationMs;

  if (retry.status !== "ok") {
    return runtimeFailed({ ...retry, tokensUsed: totalTokens, durationMs: totalDuration });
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
  ].join("\n");
  const rolePrompt = params.rolePrompts[params.role];
  return [goalSection, cycleSection, autonomySection, schemaSection, rolePrompt].join("\n\n");
}

function phaseTimeoutMs(role: AgentRole, config: Config): number {
  const minute = 60_000;
  switch (role) {
    case "scout":
      return config.runtime.timeBudget.scout * minute;
    case "worker":
      return config.runtime.timeBudget.worker * minute;
    case "gatekeeper":
      return config.runtime.timeBudget.gatekeeper * minute;
    case "retrospector":
      // Off-pipeline; budget ourselves the worker timeout as a generous upper bound.
      return config.runtime.timeBudget.worker * minute;
  }
}

interface ParseOk<T> {
  ok: true;
  value: T;
}
interface ParseFail {
  ok: false;
  error: string;
}

function parseOutput<T>(raw: string, schema: z.ZodType<T>): ParseOk<T> | ParseFail {
  // Agents are asked to emit JSON. Strip Markdown code fences if present.
  const cleaned = stripCodeFences(raw.trim());
  let json: unknown;
  try {
    json = JSON.parse(cleaned);
  } catch (err) {
    return { ok: false, error: `output was not valid JSON: ${(err as Error).message}` };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, error: zodErrorToString(parsed.error) };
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

function composeRetryInput(originalInput: string, badOutput: string, error: string): string {
  return [
    "Your previous response did not validate against the required output schema.",
    "",
    `Schema validation error: ${error}`,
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
    runtimeStatus: r.status === "timeout" ? "timeout" : "error",
    tokensUsed: r.tokensUsed,
    durationMs: r.durationMs,
  };
}
