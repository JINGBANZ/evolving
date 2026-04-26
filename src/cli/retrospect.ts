/**
 * `evolving retrospect` — off-pipeline Retrospector flow per spec §13.
 *
 * Manually invoked, never by the orchestrator. Reads the last
 * `config.retrospect.windowSize` cycles, the current in-pipeline prompt
 * files (scout/worker/gatekeeper), invokes the Retrospector agent with
 * that context, and on success writes the rendered markdown artifact to
 * `.evolving/retrospectives/<ISO-timestamp>.md`. On schema-fail or
 * runtime-fail the artifact is **not** written; spec §13 step 4.
 *
 * The Retrospector cannot write files (its tool palette excludes
 * `writeFile`). The orchestrator (this module) writes the artifact; the
 * agent only produces structured output.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runRetrospector } from "../agent-runtime/run-agent.js";
import { type AgentRuntime, createClaudeCliRuntime } from "../agent-runtime/runtime.js";
import { defaultRetrospectorGlobs } from "../agent-runtime/toolset.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import type { CycleEntry } from "../schema/log-entry.js";
import { type RetrospectiveMeta, renderRetrospective } from "./render-retrospective.js";

export interface RetrospectCommandOptions {
  cwd: string;
  tag?: string;
  /** Override the runtime factory for tests (mirrors `runCommand`). */
  runtimeFactory?: () => AgentRuntime;
  /** Override the wall-clock for deterministic artifact filenames in tests. */
  now?: () => Date;
}

export interface RetrospectCommandIO {
  print: (line: string) => void;
}

export type RetrospectCommandExit =
  | { kind: "ok"; artifactPath: string }
  | { kind: "config-error"; reason: string }
  | { kind: "agent-error"; reason: string };

export async function retrospectCommand(
  opts: RetrospectCommandOptions,
  io: RetrospectCommandIO,
): Promise<RetrospectCommandExit> {
  const tag = opts.tag ?? DEFAULT_TAG;
  const paths = resolveTagPaths(opts.cwd, tag);

  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(join(opts.cwd, "evolving.config.json"));
  } catch (err) {
    const reason = (err as Error).message;
    io.print(`retrospect aborted: ${reason}`);
    return { kind: "config-error", reason };
  }

  const loaded = await loadHistory(paths.logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`retrospect: skipped ${loaded.malformedSkipped} malformed log line(s)`);
  }
  const window = loaded.entries.slice(-config.retrospect.windowSize);

  const promptBlobs = await readInPipelinePrompts(paths.promptsDir);
  const input = composeInput({ window, promptBlobs, windowSize: config.retrospect.windowSize });

  // Surface a disk / permission failure on the artifact directory **before**
  // paying for an agent run. The mkdir is recursive + idempotent.
  await mkdir(paths.retrospectivesDir, { recursive: true });

  const runtime = opts.runtimeFactory ? opts.runtimeFactory() : createClaudeCliRuntime();
  const result = await runRetrospector(
    {
      runtime,
      config,
      rolePrompts: promptBlobs.allRoles,
      toolsetPaths: {
        logPath: paths.logPath,
        retrospectorReadGlobs: defaultRetrospectorGlobs(tag),
      },
      workingDir: opts.cwd,
      // Off-pipeline; spec §14 says the Retrospector reads prompt files, not
      // the preamble. cycleNumber 0 + empty history are inert placeholders.
      preamble: { cycleNumber: 0, historySummary: "" },
    },
    input,
  );

  if (result.kind !== "ok") {
    const reason = describeAgentFailure(result);
    io.print(`retrospect failed: ${reason} — no artifact written`);
    return { kind: "agent-error", reason };
  }

  const now = opts.now ? opts.now() : new Date();
  // ISO timestamps contain `:` which is path-illegal on Windows; replace with
  // `-`. The other ISO chars (`-`, `T`, `.`, digits, `Z`) are all path-safe.
  const artifactName = `${now.toISOString().replace(/[:]/g, "-")}.md`;
  const artifactPath = join(paths.retrospectivesDir, artifactName);
  const meta: RetrospectiveMeta = {
    generatedAt: now.toISOString(),
    cycleRange: cycleRange(window),
    counts: countByStatus(window),
  };
  const body = renderRetrospective({ output: result.output, meta });
  await writeFile(artifactPath, body, "utf8");

  io.print(`retrospective written to ${artifactPath}`);
  return { kind: "ok", artifactPath };
}

interface InPipelinePrompts {
  scout: string;
  worker: string;
  gatekeeper: string;
  /** Re-shaped for `runRetrospector`'s `rolePrompts` requirement. */
  allRoles: { scout: string; worker: string; gatekeeper: string; retrospector: string };
}

async function readInPipelinePrompts(promptsDir: string): Promise<InPipelinePrompts> {
  const [scout, worker, gatekeeper, retrospector] = await Promise.all([
    readPromptFile(join(promptsDir, "scout.md")),
    readPromptFile(join(promptsDir, "worker.md")),
    readPromptFile(join(promptsDir, "gatekeeper.md")),
    readPromptFile(join(promptsDir, "retrospector.md")),
  ]);
  return {
    scout,
    worker,
    gatekeeper,
    allRoles: { scout, worker, gatekeeper, retrospector },
  };
}

async function readPromptFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

function composeInput(args: {
  window: CycleEntry[];
  promptBlobs: InPipelinePrompts;
  windowSize: number;
}): string {
  const lines = [
    `Analyze the last ${args.windowSize} cycles and propose targeted prompt edits.`,
    "",
    "## Cycle log window (most recent last)",
    "",
    "```jsonl",
    args.window.map((e) => JSON.stringify(e)).join("\n"),
    "```",
    "",
    "## Current prompt files (verbatim)",
    "",
    "### scout.md",
    "",
    "```",
    args.promptBlobs.scout,
    "```",
    "",
    "### worker.md",
    "",
    "```",
    args.promptBlobs.worker,
    "```",
    "",
    "### gatekeeper.md",
    "",
    "```",
    args.promptBlobs.gatekeeper,
    "```",
  ];
  return lines.join("\n");
}

function cycleRange(window: CycleEntry[]): { first: number; last: number } | null {
  if (window.length === 0) return null;
  const first = window[0]?.cycle;
  const last = window[window.length - 1]?.cycle;
  if (first === undefined || last === undefined) return null;
  return { first, last };
}

function countByStatus(window: CycleEntry[]): {
  keep: number;
  discard: number;
  crash: number;
  idle: number;
} {
  const counts = { keep: 0, discard: 0, crash: 0, idle: 0 };
  for (const e of window) counts[e.status]++;
  return counts;
}

function describeAgentFailure(
  r: Awaited<ReturnType<typeof runRetrospector>> & { kind: Exclude<string, "ok"> },
): string {
  if (r.kind === "schema-failed") return `agent emitted invalid output (${r.zodError})`;
  if (r.kind === "runtime-failed") return `agent runtime ${r.runtimeStatus}`;
  return "unknown agent failure";
}
