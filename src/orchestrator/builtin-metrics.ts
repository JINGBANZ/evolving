/**
 * Built-in metrics — computed by the orchestrator without going through
 * `MetricEntry`. Per spec §10 + ADR 012: built-ins bypass the
 * compound-rejection gate because no user command is involved.
 *
 * Currently:
 *
 *   - `runBuiltinLoc` — total source lines of code under `cwd`, via
 *     `tokei` (preferred) with `cloc` as fallback. When neither tool
 *     is on PATH the result distinguishes itself with `source: null` so
 *     the orchestrator can log the "brew install tokei" hint once per
 *     run and continue.
 *
 * Anything tool-comparable to `tokei`/`cloc` that produces a single
 * number for the whole repo can live alongside `runBuiltinLoc`. User
 * scalars stay in `metrics-runner.ts`.
 */

import { type ChildProcess, spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 60_000;

export interface LocResult {
  /** Total code lines in `cwd`, or null when neither tool produced a usable result. */
  value: number | null;
  /**
   * Which tool produced the value. `null` means **neither tool is on PATH** —
   * distinct from `value: null` with a non-null `source`, which means the
   * tool ran but its output was unusable (non-zero exit, non-JSON, etc.).
   */
  source: "tokei" | "cloc" | null;
}

export interface RunBuiltinLocOptions {
  cwd: string;
  /** Per-tool wall-clock cap. Defaults to 60s. */
  timeoutMs?: number;
  /** Override PATH lookup for tests. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export async function runBuiltinLoc(opts: RunBuiltinLocOptions): Promise<LocResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = opts.env;

  const tokei = await tryTool({
    program: "tokei",
    args: ["--output", "json"],
    cwd: opts.cwd,
    timeoutMs,
    env,
    parse: (s) => parseCodeCount(s, "Total"),
  });
  if (tokei.value !== null) return { value: tokei.value, source: "tokei" };

  const cloc = await tryTool({
    program: "cloc",
    args: ["--json", "."],
    cwd: opts.cwd,
    timeoutMs,
    env,
    parse: (s) => parseCodeCount(s, "SUM"),
  });
  if (cloc.value !== null) return { value: cloc.value, source: "cloc" };

  if (!tokei.onPath && !cloc.onPath) return { value: null, source: null };
  return { value: null, source: tokei.onPath ? "tokei" : "cloc" };
}

interface ToolAttempt {
  value: number | null;
  onPath: boolean;
}

/** Parameters shared by every spawned tool attempt. */
interface SpawnOptions {
  program: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv | undefined;
}

interface TryToolOptions extends SpawnOptions {
  parse: (stdout: string) => number | null;
}

async function tryTool(opts: TryToolOptions): Promise<ToolAttempt> {
  const result = await runOnce(opts);
  if (!result.onPath) return { value: null, onPath: false };
  if (result.exitCode !== 0) return { value: null, onPath: true };
  return { value: opts.parse(result.stdout), onPath: true };
}

function parseCodeCount(stdout: string, key: "Total" | "SUM"): number | null {
  try {
    const data = JSON.parse(stdout) as Record<string, { code?: unknown } | undefined>;
    const code = data?.[key]?.code;
    return typeof code === "number" && Number.isFinite(code) ? code : null;
  } catch {
    return null;
  }
}

interface SpawnOutcome {
  /** False only when the program is missing from PATH (ENOENT). */
  onPath: boolean;
  /** null when killed by timeout or never started. */
  exitCode: number | null;
  stdout: string;
}

function runOnce(opts: SpawnOptions): Promise<SpawnOutcome> {
  const { program, args, cwd, timeoutMs, env } = opts;
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(program, args, { cwd, shell: false, env });
    let stdout = "";
    let killed = false;
    let resolved = false;

    const finish = (r: SpawnOutcome) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(r);
    };

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.on("error", () => {
      finish({ onPath: false, exitCode: null, stdout: "" });
    });
    child.on("close", (code) => {
      finish({ onPath: true, exitCode: killed ? null : code, stdout });
    });
  });
}
