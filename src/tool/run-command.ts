/**
 * `runCommand` — Worker-only tool. Runs a single command from the
 * caller-supplied allowlist, with `shell: false` so shell metacharacters
 * cannot be evaluated even if `validateCommand` somehow lets one through.
 *
 * Strategy: head + marker + spill (per `wiki/specification.md` §3 Tool
 * Layer Contract). stdout and stderr are merged into a single stream so
 * the agent sees output in the order it was produced; `truncateCommandOutput`
 * caps the head and writes the rest to a temp file whose path the agent
 * can `readFile`.
 *
 * The factory takes `allowedCommands` at construction time so the tool
 * is a closure over its config and `ToolContext` stays runtime-only.
 */

import { spawn } from "node:child_process";
import { z } from "zod";
import { truncateCommandOutput } from "./truncate-command-output.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";
import { tokenizeCommand, validateCommand } from "./validate-command.js";

const inputSchema = z.object({
  command: z.string().min(1),
});

type RunCommandInput = z.infer<typeof inputSchema>;

export interface RunCommandOptions {
  allowedCommands: readonly string[];
  /** Wall-clock cap per command. Defaults to 5 minutes. */
  timeoutMs?: number;
  /** Head-truncation point for combined stdout+stderr. Defaults to 16k chars. */
  maxOutputChars?: number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

export function createRunCommand(options: RunCommandOptions): Tool<RunCommandInput> {
  const {
    allowedCommands,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  } = options;

  return {
    name: "runCommand",
    description:
      "Run a single command from the project's allowlist. The command string must match an allowlist entry byte-for-byte, including any quote characters. Compound commands (with ;, &&, ||, |, backticks, or $()) are always rejected. Output is merged stdout+stderr; if too long, the head is shown with a marker pointing at a temp file containing the full output. The exit code is in the result header — callers reading exit semantics should parse `data` rather than relying on `isError`, which is a coarse 'something went wrong' signal.",
    inputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      const validation = validateCommand(input.command, allowedCommands);
      if (!validation.ok) {
        return { data: validation.reason, isError: true };
      }

      const tokens = tokenizeCommand(input.command);
      const [program, ...args] = tokens;
      if (!program) {
        return { data: "command tokenized to nothing", isError: true };
      }

      const result = await runWithTimeout(program, args, ctx.cwd, timeoutMs);
      const truncated = truncateCommandOutput(result.output, maxOutputChars);

      const header = result.timedOut
        ? `// command timed out after ${timeoutMs}ms`
        : `// exit code: ${result.exitCode ?? "null"}`;
      const data = applyHardBackstop(`${header}\n${truncated.output}`);

      // `isError` is a coarse signal: timed-out OR non-zero exit. The exit
      // code itself is in the data header. Callers that distinguish exit
      // codes (e.g. the orchestrator's metric runner, where non-zero means
      // "record null", not "crash") should read the header, not isError.
      return { data, isError: result.timedOut || result.exitCode !== 0 };
    },
  };
}

interface SpawnResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

function runWithTimeout(
  program: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, shell: false });
    let output = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ output: `${output}\nspawn error: ${err.message}`, exitCode: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output, exitCode: code, timedOut });
    });
  });
}
