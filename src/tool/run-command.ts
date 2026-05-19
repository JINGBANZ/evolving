/**
 * `runCommand` — Worker-only tool. Runs a single command through the
 * project's sandbox (`sandbox.spawn`), which enforces the boundaries
 * contract (path scope, network allow-list, command parsing) and returns
 * a structured result.
 *
 * Strategy: head + marker + spill (per `wiki/specification.md` §3 Tool
 * Layer Contract). stdout and stderr are merged into a single stream so
 * the agent sees output in the order it was produced; `truncateCommandOutput`
 * caps the head and writes the rest to a temp file whose path the agent
 * can `readFile`.
 *
 * The factory takes the sandbox + cwd + timeout at construction time so
 * the tool is a closure over its config and `ToolContext` stays
 * runtime-only.
 */

import { z } from "zod";
import type { SandboxManager } from "../sandbox/manager.js";
import { truncateCommandOutput } from "./truncate-command-output.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  command: z.string().min(1),
});

type RunCommandInput = z.infer<typeof inputSchema>;

export interface RunCommandOptions {
  /** Sandbox handle. Every command is routed through `sandbox.spawn`. */
  sandbox: SandboxManager;
  /**
   * Working directory for the spawned command. When omitted, falls back
   * to `ctx.cwd` from the agent runtime at execute-time.
   */
  cwd?: string;
  /** Wall-clock cap per command. Defaults to 5 minutes. */
  timeoutMs?: number;
  /** Head-truncation point for combined stdout+stderr. Defaults to 16k chars. */
  maxOutputChars?: number;
  /**
   * Optional caller-owned AbortSignal. Forwarded into `sandbox.spawn` so an
   * external abort (orchestrator-side SIGINT) tears down the bash-tool
   * subprocess instead of waiting on the 5-minute default timeout. The
   * factory captures the signal at construction time. **As of M1.3 no
   * production caller passes one** — `buildToolset` doesn't yet thread the
   * cycle's signal into here, so bash-tool spawns still rely on their own
   * timeout under SIGINT. M1.4 closes that gap.
   */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

export function createRunCommand(options: RunCommandOptions): Tool<RunCommandInput> {
  const {
    sandbox,
    cwd: factoryCwd,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
    signal,
  } = options;

  return {
    name: "runCommand",
    description:
      "Run a shell command in the per-cycle sandbox. The sandbox enforces filesystem and network boundaries at the OS level — your worktree is writable, paths outside it are not, credentials are unreadable. Output is merged stdout+stderr; if too long, the head is shown with a marker pointing at a temp file containing the full output. The exit code is in the result header — callers reading exit semantics should parse `data` rather than relying on `isError`, which is a coarse 'something went wrong' signal.",
    inputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      const spawnCwd = factoryCwd ?? ctx.cwd;
      const r = await sandbox.spawn({
        command: input.command,
        cwd: spawnCwd,
        timeoutMs,
        signal,
      });
      if (r.timedOut) {
        return {
          data: `runCommand timeout after ${timeoutMs}ms: ${input.command}`,
          isError: true,
        };
      }
      const merged = `${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}`;
      const truncated = truncateCommandOutput(merged, maxOutputChars);
      const body = applyHardBackstop(truncated.output);
      if (r.exitCode !== 0) {
        return { data: `[exit ${r.exitCode}]\n${body}`, isError: true };
      }
      return { data: body, isError: false };
    },
  };
}
