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
import { PROMPT_FILES } from "../agent-runtime/default-prompts.js";
import { runRetrospector } from "../agent-runtime/run-agent.js";
import { type AgentRuntime, runtimeFromConfig } from "../agent-runtime/runtime.js";
import { loadConfig } from "../persistence/config-loader.js";
import { loadHistory } from "../persistence/load-history.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";
import type { CycleEntry } from "../schema/log-entry.js";
import { type RetrospectiveMeta, renderRetrospective } from "./render-retrospective.js";
import { formatActivityLine } from "./run.js";

export interface RetrospectCommandOptions {
  cwd: string;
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
  runId: string;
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
    config = await loadConfig(join(opts.cwd, ".evolving/config.json"));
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

  // The dispatcher threads `runtime.allowedDomains` from the config into
  // the constructed adapter; per-cycle `logPath` rides on
  // `AgentRunOptions` and is set by `runAgent` only for the retrospector
  // role, so retrospect's invocation here doesn't need to plumb it.
  const runtime = opts.runtimeFactory ? opts.runtimeFactory() : runtimeFromConfig(config);
  io.print("  → retrospector (analyzing window — calling agent)");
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
      onActivity: (event) => {
        const line = formatActivityLine(event);
        if (line) io.print(`      ${line}`);
      },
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
  const artifactName = `${isoStamp}-${layout.runId}.md`;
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
  /**
   * Re-shaped for `runRetrospector`'s `rolePrompts` requirement. The record
   * must be total over `AgentRole`; the retrospector role never inspects the
   * `pr-writer` entry (pr-writer is off-pipeline). We read `pr-writer.md`
   * from disk with the same ENOENT fallback used for the other roles.
   */
  allRoles: {
    scout: string;
    worker: string;
    gatekeeper: string;
    retrospector: string;
    "pr-writer": string;
  };
}

async function readInPipelinePrompts(promptsDir: string): Promise<InPipelinePrompts> {
  const [scout, worker, gatekeeper, retrospector, prWriter] = await Promise.all([
    readPromptFile(join(promptsDir, "scout.md"), PROMPT_FILES["scout.md"]),
    readPromptFile(join(promptsDir, "worker.md"), PROMPT_FILES["worker.md"]),
    readPromptFile(join(promptsDir, "gatekeeper.md"), PROMPT_FILES["gatekeeper.md"]),
    readPromptFile(join(promptsDir, "retrospector.md"), PROMPT_FILES["retrospector.md"]),
    readPromptFile(join(promptsDir, "pr-writer.md"), PROMPT_FILES["pr-writer.md"]),
  ]);
  return {
    scout,
    worker,
    gatekeeper,
    allRoles: {
      scout,
      worker,
      gatekeeper,
      retrospector,
      "pr-writer": prWriter,
    },
  };
}

async function readPromptFile(path: string, fallback = ""): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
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
