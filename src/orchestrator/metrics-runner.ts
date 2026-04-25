/**
 * Scalar metrics runner. Per spec §10, each configured metric command
 * is executed at baseline (cycle start) and post-work (after Worker)
 * by the orchestrator — not by any agent. The numeric stdout becomes
 * the metric value; failure or non-numeric output records `null`.
 *
 * Two responsibilities, kept separate so they can be tested in
 * isolation:
 *
 *   - `runMetrics(opts)` spawns each metric command and returns a
 *     `MetricSnapshot` (per-name `number | null`). Honors
 *     `sampleEveryNCycles` — between samples the entry is `null`,
 *     never a stale value.
 *   - `mergeScalarStats(baseline, postWork, metrics)` packs the two
 *     snapshots plus the configured `direction` into the
 *     `ScalarStats` shape from `src/schema/log-entry.ts`, computing
 *     the `improved` flag (null when direction is missing or either
 *     endpoint is null).
 *
 * Spec §10 also says metric commands run "under the same
 * command-whitelist machinery as `runCommand`": `validateCommand` is
 * called with `[entry.command]` as the (single-entry) allowlist so
 * compound operators are still rejected. Each metric is implicitly
 * allowed against itself.
 */

import { spawn } from "node:child_process";
import type { Config, MetricEntry } from "../schema/config.js";
import type { ScalarStats } from "../schema/log-entry.js";
import { tokenizeCommand, validateCommand } from "../tool/validate-command.js";

export type MetricSnapshot = Record<string, number | null>;

export interface RunMetricsOptions {
  cwd: string;
  cycleNumber: number;
  metrics: Config["metrics"];
  /** Per-command wall-clock cap. Defaults to 60s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export async function runMetrics(opts: RunMetricsOptions): Promise<MetricSnapshot> {
  const { cwd, cycleNumber, metrics, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  const out: MetricSnapshot = {};
  for (const [name, entry] of Object.entries(metrics)) {
    if (entry.sampleEveryNCycles && cycleNumber % entry.sampleEveryNCycles !== 0) {
      out[name] = null;
      continue;
    }
    out[name] = await runOne(entry, cwd, timeoutMs);
  }
  return out;
}

async function runOne(entry: MetricEntry, cwd: string, timeoutMs: number): Promise<number | null> {
  // Compound rejection via the same gate runCommand uses; a metric
  // command is implicitly allow-listed against itself.
  const validation = validateCommand(entry.command, [entry.command]);
  if (!validation.ok) return null;

  const tokens = tokenizeCommand(entry.command);
  const [program, ...args] = tokens;
  if (!program) return null;

  const result = await runOnce(program, args, cwd, timeoutMs);
  if (result.exitCode !== 0) return null;

  const trimmed = result.stdout.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

interface SpawnResult {
  stdout: string;
  exitCode: number | null;
}

function runOnce(
  program: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, shell: false });
    let stdout = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    // stderr is intentionally discarded — metrics return numbers; noise on
    // stderr should not pollute the parsed value.
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ stdout: "", exitCode: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, exitCode: killed ? null : code });
    });
  });
}

export function mergeScalarStats(
  baseline: MetricSnapshot,
  postWork: MetricSnapshot,
  metrics: Config["metrics"],
): ScalarStats {
  const result: ScalarStats = {};
  for (const [name, entry] of Object.entries(metrics)) {
    const b = baseline[name] ?? null;
    const p = postWork[name] ?? null;
    const direction = entry.direction;
    let improved: boolean | null;
    if (!direction || b === null || p === null) {
      improved = null;
    } else {
      improved = direction === "higher" ? p > b : p < b;
    }
    result[name] =
      direction === undefined
        ? { baseline: b, postWork: p, improved }
        : { baseline: b, postWork: p, direction, improved };
  }
  return result;
}
