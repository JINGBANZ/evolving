/**
 * `evolving dashboard` — serve a read-only live view of a run's cycle log in
 * the browser (prototype). Resolves `--run` exactly like `evolving history`,
 * then tails the run-keyed `log.jsonl` over SSE. See `src/dashboard/server.ts`
 * for the transport and the SSH-tunnel note for remote (VPS) viewing.
 *
 * Long-running: the command blocks until Ctrl+C, by design — it's a server.
 */

import { type DashboardServer, startDashboardServer } from "../dashboard/server.js";
import { resolveRunPaths } from "../persistence/run-paths.js";
import { type RunRecord, resolveRun } from "../persistence/run-registry.js";

export interface DashboardCommandOptions {
  cwd: string;
  /** Select a specific run by 8-hex `runId`. */
  run?: string;
  /** TCP port to bind. Defaults to 4317. */
  port?: number;
  /** Interface to bind. Defaults to 127.0.0.1 (loopback only). */
  host?: string;
}

export interface DashboardCommandIO {
  print: (line: string) => void;
}

export interface DashboardCommandDeps {
  /** Start the server. Overridable in tests. */
  startServer?: typeof startDashboardServer;
  /**
   * Block until the operator stops the server. Defaults to waiting on
   * SIGINT/SIGTERM; tests inject a waiter that closes the server immediately.
   */
  waitForShutdown?: (server: DashboardServer) => Promise<void>;
}

export type DashboardCommandExit =
  | { kind: "ok" }
  | { kind: "run-not-found"; reason: string }
  | { kind: "run-ambiguous"; reason: string; runs: readonly RunRecord[] };

const DEFAULT_PORT = 4317;
const DEFAULT_HOST = "127.0.0.1";

/**
 * Start the server and resolve when it has been shut down (Ctrl+C). Exposed as
 * a separate awaitable so tests can drive the server without the signal wait.
 */
export async function dashboardCommand(
  opts: DashboardCommandOptions,
  io: DashboardCommandIO,
  deps: DashboardCommandDeps = {},
): Promise<DashboardCommandExit> {
  const startServer = deps.startServer ?? startDashboardServer;
  const park = deps.waitForShutdown ?? waitForSignal;
  const result = await resolveRun({ userRepoRoot: opts.cwd, runId: opts.run });
  if (result.kind === "ambiguous") {
    const lines = result.runs.map((r) => `  ${r.runId}`);
    const reason = `multiple runs exist; pass --run <runId> to select one:\n${lines.join("\n")}`;
    io.print(reason);
    return { kind: "run-ambiguous", reason, runs: result.runs };
  }
  if (result.kind === "not-found") {
    return { kind: "run-not-found", reason: result.reason };
  }

  const paths = resolveRunPaths(opts.cwd, result.run.runId);
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;

  const server = await startServer({
    logFile: paths.logFile,
    runId: result.run.runId,
    host,
    port,
  });

  // A wildcard bind (0.0.0.0 / ::) isn't a usable URL — it's still reachable
  // via loopback, so show that for the local hint.
  const localHost = host === "0.0.0.0" || host === "::" ? "localhost" : host;
  io.print(`dashboard live for run ${result.run.runId}`);
  io.print(`  local:  http://${localHost}:${server.port}`);
  if (host === "127.0.0.1" || host === "localhost") {
    // Loopback-only bind: a VPS operator reaches this from a desktop over an
    // SSH tunnel, so nothing is exposed publicly. This one-shot tunnel dies
    // with the SSH process; a persistent tunnel (autossh / Tailscale) that
    // survives reboots is a future improvement — see the PR's "Future work".
    io.print(`  remote: ssh -N -L ${server.port}:localhost:${server.port} <user>@<vps-host>`);
    io.print(`          then open http://localhost:${server.port} on your desktop`);
  }
  io.print("Ctrl+C to stop.");

  await park(server);
  return { kind: "ok" };
}

function waitForSignal(server: DashboardServer): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = (): void => {
      void server.close().then(() => resolve());
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
