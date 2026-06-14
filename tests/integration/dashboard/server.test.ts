import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboardServer } from "../../../src/dashboard/server.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempLog(): string {
  const dir = mkdtempSync(join(tmpdir(), "evolving-dash-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "log.jsonl");
}

async function serve(
  logFile: string,
  extra: Partial<Parameters<typeof startDashboardServer>[0]> = {},
) {
  const server = await startDashboardServer({
    logFile,
    runId: "deadbeef",
    host: "127.0.0.1",
    port: 0,
    pollIntervalMs: 20,
    ...extra,
  });
  cleanups.push(() => server.close());
  return { server, base: `http://127.0.0.1:${server.port}` };
}

/** Minimal SSE client: collects raw frames and decoded `data:` payloads. */
function openSse(url: string, headers: Record<string, string> = {}) {
  const frames: string[] = [];
  const datas: string[] = [];
  let closed = false;
  let cancel: (() => Promise<void>) | undefined;

  const pump = (async () => {
    const res = await fetch(url, { headers });
    const reader = res.body?.getReader();
    if (!reader) return;
    cancel = () => reader.cancel();
    const dec = new TextDecoder();
    let buf = "";
    while (!closed) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i = buf.indexOf("\n\n");
      while (i !== -1) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        frames.push(frame);
        const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
        if (dataLine) datas.push(dataLine.slice(5).trim());
        i = buf.indexOf("\n\n");
      }
    }
  })().catch(() => {});

  return {
    frames,
    datas,
    async waitFor(pred: () => boolean, ms = 2000): Promise<boolean> {
      const deadline = Date.now() + ms;
      while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
      return pred();
    },
    async close(): Promise<void> {
      closed = true;
      await cancel?.().catch(() => {});
      await pump;
    },
  };
}

function entry(cycle: number, status = "keep"): string {
  return JSON.stringify({ cycle, status, timestamp: new Date(2026, 0, cycle).toISOString() });
}

describe("dashboard HTTP routes", () => {
  test("GET / serves the standalone HTML page", async () => {
    const { base } = await serve(tempLog());
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("new EventSource");
  });

  test("GET /healthz returns ok", async () => {
    const { base } = await serve(tempLog());
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  test("unknown path 404s and non-GET 405s", async () => {
    const { base } = await serve(tempLog());
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
  });

  test("rejects a second server on an already-bound port", async () => {
    const { server } = await serve(tempLog());
    await expect(
      startDashboardServer({
        logFile: tempLog(),
        runId: "x",
        host: "127.0.0.1",
        port: server.port,
      }),
    ).rejects.toThrow();
  });
});

describe("dashboard SSE stream", () => {
  test("replays existing log lines on connect and skips blank lines", async () => {
    const log = tempLog();
    // Trailing blank line exercises the empty-line skip path.
    writeFileSync(log, `${entry(1)}\n${entry(2)}\n\n`);
    const { base } = await serve(log);

    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.datas.length >= 2)).toBe(true);
    expect(JSON.parse(sse.datas[0]).cycle).toBe(1);
    expect(JSON.parse(sse.datas[1]).cycle).toBe(2);
    expect(sse.datas).toHaveLength(2); // blank line produced no event
    expect(sse.frames.some((f) => f.startsWith("retry:"))).toBe(true);
  });

  test("streams a line appended while a client is connected", async () => {
    const log = tempLog();
    writeFileSync(log, `${entry(1)}\n`);
    const { base } = await serve(log);

    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);

    appendFileSync(log, `${entry(2, "discard")}\n`);
    expect(await sse.waitFor(() => sse.datas.length >= 2)).toBe(true);
    expect(JSON.parse(sse.datas[1]).cycle).toBe(2);
  });

  test("resumes from Last-Event-ID, replaying only newer lines", async () => {
    const log = tempLog();
    const line1 = `${entry(1)}\n`;
    writeFileSync(log, `${line1}${entry(2)}\n`);
    const { base } = await serve(log);
    const offsetAfterLine1 = Buffer.byteLength(line1, "utf8");

    const sse = openSse(`${base}/events`, { "Last-Event-ID": String(offsetAfterLine1) });
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);
    expect(JSON.parse(sse.datas[0]).cycle).toBe(2);
    // Give the poller a beat to prove cycle 1 is NOT re-sent.
    await new Promise((r) => setTimeout(r, 60));
    expect(sse.datas).toHaveLength(1);
  });

  test("restarts from the top when the log shrank (rotation)", async () => {
    const log = tempLog();
    writeFileSync(log, `${entry(1)}\n`);
    const { base } = await serve(log);
    // Last-Event-ID past EOF forces offset > size → reset → re-stream from 0.
    const sse = openSse(`${base}/events`, { "Last-Event-ID": "999999" });
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);
    expect(JSON.parse(sse.datas[0]).cycle).toBe(1);
  });

  test("emits keep-alive heartbeat comments", async () => {
    const { base } = await serve(tempLog(), { heartbeatIntervalMs: 20 });
    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.frames.some((f) => f.includes("ping")))).toBe(true);
  });

  test("buffers a line written in two halves across polls and emits it once, intact", async () => {
    const log = tempLog();
    writeFileSync(log, "");
    const { base } = await serve(log);
    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());

    const full = entry(1);
    const cut = Math.floor(full.length / 2);
    // Write a partial line, let at least one poll observe it, then finish it.
    appendFileSync(log, full.slice(0, cut));
    await new Promise((r) => setTimeout(r, 60));
    appendFileSync(log, `${full.slice(cut)}\n`);

    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    // Exactly one event, and it parses — the old string-buffer re-read the
    // partial bytes and produced a duplicated, unparseable prefix.
    expect(sse.datas).toHaveLength(1);
    expect(JSON.parse(sse.datas[0]).cycle).toBe(1);
  });

  test("decodes a multi-byte UTF-8 char split across a poll boundary", async () => {
    const log = tempLog();
    writeFileSync(log, "");
    const { base } = await serve(log);
    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());

    const obj = { cycle: 1, status: "idle", timestamp: "t", note: "café—✓" };
    const bytes = Buffer.from(`${JSON.stringify(obj)}\n`, "utf8");
    // Split two bytes from the end, inside the 3-byte ✓ (U+2713) sequence.
    appendFileSync(log, bytes.subarray(0, bytes.length - 2));
    await new Promise((r) => setTimeout(r, 60));
    appendFileSync(log, bytes.subarray(bytes.length - 2));

    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);
    expect(JSON.parse(sse.datas[0]).note).toBe("café—✓"); // no U+FFFD corruption
  });

  test("survives the log being deleted mid-stream and resyncs when recreated", async () => {
    const log = tempLog();
    writeFileSync(log, `${entry(1)}\n`);
    const { base } = await serve(log);
    const sse = openSse(`${base}/events`);
    cleanups.push(() => sse.close());
    expect(await sse.waitFor(() => sse.datas.length >= 1)).toBe(true);

    rmSync(log);
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(log, `${entry(1)}\n${entry(2)}\n`);

    // No crash/unhandled rejection; the rotation reset re-streams from the top.
    expect(await sse.waitFor(() => sse.datas.some((d) => JSON.parse(d).cycle === 2))).toBe(true);
  });
});
