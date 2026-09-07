/**
 * Shared subprocess seam for the `codex` and `claude-code` adapters. Both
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
  options: { cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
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
      // When set, replaces the child's environment wholesale — callers that
      // pass `env` spread `process.env` themselves. Left undefined for the
      // common case so the child inherits the parent environment unchanged.
      ...(options.env ? { env: options.env } : {}),
      detached: true,
    });
}

export const defaultSpawn: SpawnFn = makeDefaultSpawn();

/**
 * Accumulates newline-delimited stdout chunks into complete lines.
 *
 * A subprocess `data` event can split a JSONL line across chunk boundaries,
 * so a partial trailing line must be buffered until the next chunk completes
 * it. Both CLI adapters (`codex`, `claude-code`) parse JSONL stdout the same
 * way: feed each chunk through {@link push} to get the lines it completed,
 * then call {@link flush} after the child closes to recover any final line
 * that never ended with a newline. Encapsulating the residue bookkeeping
 * here removes the drift-prone duplication of that ~6-line pattern.
 */
export class StdoutLineBuffer {
  private residue: string;

  constructor() {
    this.residue = "";
  }

  /**
   * Append a chunk and return every complete line it produced. A partial
   * trailing line (no terminating newline) is retained internally until a
   * later chunk — or {@link flush} — completes it.
   */
  push(chunk: string): string[] {
    const lines = (this.residue + chunk).split("\n");
    this.residue = lines.pop() ?? "";
    return lines;
  }

  /**
   * Return the buffered final line (if non-empty) and clear it. Call once
   * after the child closes to drain a last line that lacked a trailing
   * newline. Returns `null` when nothing remains buffered.
   */
  flush(): string | null {
    if (this.residue.length === 0) return null;
    const last = this.residue;
    this.residue = "";
    return last;
  }
}
