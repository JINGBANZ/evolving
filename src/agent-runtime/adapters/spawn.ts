/**
 * Shared subprocess seam for the `codex` and `claude-cli` adapters. Both
 * adapters drive a CLI binary via `node:child_process`'s `spawn` and accept
 * the same injectable `SpawnFn` shape so tests can substitute a fake that
 * yields a synthetic event stream without a real binary on PATH.
 */

import { type ChildProcess, spawn } from "node:child_process";

/**
 * Injectable seam — defaults to `node:child_process`'s `spawn`. Tests
 * substitute a fake that emits a synthetic event stream so the adapter
 * can be exercised without a real binary on PATH.
 */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
) => ChildProcess;

export const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, [...args], { cwd: options.cwd, signal: options.signal });
