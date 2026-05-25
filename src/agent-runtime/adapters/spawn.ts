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

/**
 * Build a {@link SpawnFn} backed by a given `spawn` implementation. The
 * child is spawned **`detached`** — i.e. as the leader of a new process
 * group — so that a Ctrl+C delivered by the terminal to evolving's
 * foreground process group does **not** reach the agent. Without this, the
 * agent CLI would receive SIGINT directly and exit on the *first* Ctrl+C,
 * defeating the two-stage interrupt protocol (first SIGINT = let the cycle
 * finish, second = abort). The agent is torn down only by the explicit
 * abort `signal` (second SIGINT / SIGTERM), which the adapter chains to the
 * `signal` option below; the agent CLI forwards that to its own children,
 * the same teardown path the SIGTERM abort already relies on.
 *
 * The child is intentionally **not** `unref()`-ed: the parent still waits on
 * its `close` event for the phase result.
 *
 * The `spawnImpl` seam exists so tests can assert the spawn options without
 * launching a real process.
 */
export function makeDefaultSpawn(spawnImpl: typeof spawn = spawn): SpawnFn {
  return (command, args, options) =>
    spawnImpl(command, [...args], {
      cwd: options.cwd,
      signal: options.signal,
      detached: true,
    });
}

export const defaultSpawn: SpawnFn = makeDefaultSpawn();
