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
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import { DEFAULT_TAG, resolveTagPaths } from "../persistence/tag-paths.js";
import type { CycleEntry } from "../schema/log-entry.js";
import { type RetrospectiveMeta, renderRetrospective } from "./render-retrospective.js";

export interface RetrospectCommandOptions {
  cwd: string;
  /**
   * Legacy selector. When `--run`/`--label` are absent and `--tag` is
   * present, the command operates on the legacy `.evolving/<tag>/` layout.
   * Task 33 removes this entirely.
   */
  tag?: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** Select a specific run by user-assigned label. */
  label?: string;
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
  | { kind: "agent-error"; reason: string }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

interface ResolvedLayout {
  /** When present, identifies the per-run layout. Absent for legacy `--tag`. */
  runId?: string;
  logPath: string;
  promptsDir: string;
  retrospectivesDir: string;
  /** Globs the Retrospector's read tools may match. */
  retrospectorReadGlobs: readonly string[];
}

async function resolveLayout(
  opts: RetrospectCommandOptions,
): Promise<
  | { kind: "ok"; layout: ResolvedLayout }
  | { kind: "not-found"; reason: string }
  | { kind: "ambiguous"; runs: readonly RunRecord[] }
> {
  const wantsRunPath = opts.run !== undefined || opts.label !== undefined;
  const wantsLegacyTag = !wantsRunPath && opts.tag !== undefined;

  if (wantsLegacyTag) {
    const tag = opts.tag ?? DEFAULT_TAG;
    const paths = resolveTagPaths(opts.cwd, tag);
    return {
      kind: "ok",
      layout: {
        logPath: paths.logPath,
        promptsDir: paths.promptsDir,
        retrospectivesDir: paths.retrospectivesDir,
        retrospectorReadGlobs: defaultRetrospectorGlobs(tag),
      },
    };
  }

  const result = await resolveRun({
    userRepoRoot: opts.cwd,
    runId: opts.run,
    label: opts.label,
  });

  if (result.kind === "ok") {
    const paths = resolveRunPaths(opts.cwd, result.run.runId);
    return {
      kind: "ok",
      layout: {
        runId: result.run.runId,
        logPath: paths.logFile,
        promptsDir: paths.promptsDir,
        retrospectivesDir: paths.retrospectivesDir,
        // Prompts are run-independent under the run-path layout.
        retrospectorReadGlobs: [".evolving/prompts/*.md"],
      },
    };
  }
  if (result.kind === "ambiguous") {
    return { kind: "ambiguous", runs: result.runs };
  }
  // not-found. With no selector, fall back to legacy main for projects that
  // haven't migrated to worktree runs. With an explicit selector, surface it.
  if (!wantsRunPath) {
    const paths = resolveTagPaths(opts.cwd, DEFAULT_TAG);
    return {
      kind: "ok",
      layout: {
        logPath: paths.logPath,
        promptsDir: paths.promptsDir,
        retrospectivesDir: paths.retrospectivesDir,
        retrospectorReadGlobs: defaultRetrospectorGlobs(DEFAULT_TAG),
      },
    };
  }
  return { kind: "not-found", reason: result.reason };
}

export async function retrospectCommand(
  opts: RetrospectCommandOptions,
  io: RetrospectCommandIO,
): Promise<RetrospectCommandExit> {
  const layoutResult = await resolveLayout(opts);
  if (layoutResult.kind === "not-found") {
    return { kind: "run-not-found", reason: layoutResult.reason };
  }
  if (layoutResult.kind === "ambiguous") {
    const lines = layoutResult.runs.map((r) =>
      r.label ? `  ${r.runId} (${r.label})` : `  ${r.runId}`,
    );
    const reason = `multiple runs exist; pass --run <runId> or --label <name> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: layoutResult.runs };
  }
  const layout = layoutResult.layout;

  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(join(opts.cwd, "evolving.config.json"));
  } catch (err) {
    const reason = (err as Error).message;
    io.print(`retrospect aborted: ${reason}`);
    return { kind: "config-error", reason };
  }

  const loaded = await loadHistory(layout.logPath);
  if (loaded.malformedSkipped > 0) {
    io.print(`retrospect: skipped ${loaded.malformedSkipped} malformed log line(s)`);
  }
  const window = loaded.entries.slice(-config.retrospect.windowSize);

  const promptBlobs = await readInPipelinePrompts(layout.promptsDir);
  const input = composeInput({ window, promptBlobs, windowSize: config.retrospect.windowSize });

  // Surface a disk / permission failure on the artifact directory **before**
  // paying for an agent run. The mkdir is recursive + idempotent.
  await mkdir(layout.retrospectivesDir, { recursive: true });

  const runtime = opts.runtimeFactory ? opts.runtimeFactory() : createClaudeCliRuntime();
  const result = await runRetrospector(
    {
      runtime,
      config,
      rolePrompts: promptBlobs.allRoles,
      toolsetPaths: {
        logPath: layout.logPath,
        retrospectorReadGlobs: layout.retrospectorReadGlobs,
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
  // Per-run artifacts append `-<runId>` so retrospectives from different runs
  // don't collide in the shared `.evolving/retrospectives/` directory.
  const isoStamp = now.toISOString().replace(/[:]/g, "-");
  const artifactName =
    layout.runId !== undefined ? `${isoStamp}-${layout.runId}.md` : `${isoStamp}.md`;
  const artifactPath = join(layout.retrospectivesDir, artifactName);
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
