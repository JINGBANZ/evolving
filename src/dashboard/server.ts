/**
 * Read-only live dashboard server (prototype).
 *
 * Mirrors the design pi-autoresearch uses: the append-only cycle log
 * (`.evolving/runs/<runId>/log.jsonl`) is the single source of truth, and the
 * browser is a passive observer that re-reads it as it grows. We never push
 * control back into the loop — the dashboard cannot mutate a run.
 *
 * Transport is Server-Sent Events (SSE) over Node's built-in `http`, so there
 * are no new dependencies. SSE is one-directional (server → browser), which is
 * exactly a dashboard's shape, and the browser's native `EventSource`
 * auto-reconnects (default 3s) and replays from `Last-Event-ID` for free.
 *
 * The log is tailed by polling `fs.stat` rather than `fs.watch`: the loop emits
 * at most one line every few minutes, so a 1s poll is imperceptibly behind, and
 * polling sidesteps `fs.watch`'s well-known cross-platform unreliability and its
 * inability to watch a not-yet-created file (the log doesn't exist until the
 * first cycle resolves).
 *
 * SECURITY: binds to 127.0.0.1 by default. On a VPS, view it from a local
 * desktop over an SSH tunnel (`ssh -L 4317:localhost:4317 user@vps`) — nothing
 * is exposed to the public internet, so no auth/TLS layer is needed here.
 */

import { createReadStream, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { renderDashboardHtml } from "./html.js";

export interface DashboardServerOptions {
  /** Absolute path to the run's append-only `log.jsonl`. */
  logFile: string;
  /** Human-facing run id, shown in the page header. */
  runId: string;
  /** TCP port to listen on. */
  port: number;
  /** Interface to bind. Defaults to loopback; see SECURITY note above. */
  host: string;
  /** Tail poll interval in ms. */
  pollIntervalMs?: number;
  /** SSE keep-alive comment interval in ms. */
  heartbeatIntervalMs?: number;
}

export interface DashboardServer {
  /** The bound port (useful when caller passed 0 for an ephemeral port). */
  readonly port: number;
  /** Stop accepting connections and release the listener. */
  close: () => Promise<void>;
}

const SSE_RETRY_MS = 3000;
const HEARTBEAT_MS = 15000;
const DEFAULT_POLL_MS = 1000;

/**
 * Read the byte slice `[from, size)` of a file. Streamed so a large log isn't
 * loaded whole on every poll — only the freshly-appended bytes. Returns raw
 * bytes (not a decoded string) so the caller can split on the `\n` byte and
 * decode only complete lines — a multi-byte UTF-8 char straddling a poll
 * boundary would otherwise decode to U+FFFD. Callers only invoke this when
 * `size > from`, so the range is always non-empty.
 */
async function readBytes(path: string, from: number, size: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = createReadStream(path, { start: from, end: size - 1 });
    stream.on("data", (c) => chunks.push(c as Buffer));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function fileSize(path: string): Promise<number> {
  let s: Stats;
  try {
    s = await stat(path);
  } catch {
    return 0; // log not created until the first cycle resolves
  }
  return s.size;
}

/**
 * Stream the log over SSE. The event `id` is the cumulative byte offset of the
 * end of each complete line, so a reconnecting client's `Last-Event-ID` lets us
 * resume mid-file without re-sending the whole history.
 */
function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  opts: DashboardServerOptions,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // disable proxy buffering (nginx)
  });
  res.write(`retry: ${SSE_RETRY_MS}\n\n`);

  const lastEventId = Number(req.headers["last-event-id"]);
  // `consumed` is the absolute byte offset of the end of the last complete line
  // emitted — it's the SSE event `id`, and a reconnecting client's
  // `Last-Event-ID` resumes from it. `pending` holds the bytes after `consumed`
  // that don't yet form a complete line; the byte cursor we read from is
  // `consumed + pending.length`, so a partial line is never re-read.
  let consumed = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : 0;
  let pending: Buffer = Buffer.alloc(0);
  let stopped = false;

  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;

  const heartbeat = setInterval(() => {
    if (!stopped) res.write(": ping\n\n");
  }, opts.heartbeatIntervalMs ?? HEARTBEAT_MS);

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const size = await fileSize(opts.logFile);
      const readFrom = consumed + pending.length;
      if (size < readFrom) {
        // File shrank/rotated (e.g. a fresh run reused the path) — restart.
        consumed = 0;
        pending = Buffer.alloc(0);
        return;
      }
      if (size === readFrom) return; // nothing new appended
      const chunk = await readBytes(opts.logFile, readFrom, size);
      // `buf` is the byte stream starting at absolute offset `consumed`.
      let buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let nl = buf.indexOf(0x0a);
      while (nl !== -1) {
        const text = buf.subarray(0, nl).toString("utf8").trim();
        consumed += nl + 1; // advance past the line + its newline
        if (!stopped && text.length > 0) {
          res.write(`id: ${consumed}\nevent: cycle\ndata: ${text}\n\n`);
        }
        buf = buf.subarray(nl + 1);
        nl = buf.indexOf(0x0a);
      }
      pending = buf; // leftover partial line (possibly empty)
    } catch {
      // A read can lose a race with rotation/deletion (the file vanished
      // between the stat and the open). Treat it as "nothing this tick"; the
      // next poll re-stats and resyncs. Swallowing here also prevents an
      // unhandled rejection from the `void tick()` call sites below.
    }
  };

  // Drain the existing history immediately, then poll for appends.
  void tick();
  const timer = setInterval(() => void tick(), pollMs);

  const cleanup = (): void => {
    stopped = true;
    clearInterval(timer);
    clearInterval(heartbeat);
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
}

export async function startDashboardServer(opts: DashboardServerOptions): Promise<DashboardServer> {
  const html = renderDashboardHtml(opts.runId);

  // Track live sockets so `close()` can tear down long-lived SSE connections
  // (and idle keep-alive sockets) instead of blocking until they drain on
  // their own. Equivalent to `server.closeAllConnections()`, but that call
  // isn't portable across the Node/bun runtimes this project targets.
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method !== "GET") {
      res.writeHead(405).end("method not allowed");
      return;
    }
    if (url === "/" || url.startsWith("/?")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (url === "/events" || url.startsWith("/events?")) {
      handleEvents(req, res, opts);
      return;
    }
    if (url === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }
    res.writeHead(404).end("not found");
  });

  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : opts.port;

  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Destroy live sockets first; otherwise an open SSE connection (or an
        // idle keep-alive socket) keeps `close()` pending and Ctrl+C hangs.
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
