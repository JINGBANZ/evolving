# Dashboard

`evolving dashboard` serves a **read-only, live browser view** of a run's cycle log. It is the real-time counterpart to [`evolving history`](./architecture.md#9-cli-interface--onboarding): where `history` prints a one-shot table, the dashboard tails the run's log and streams each cycle to the page as it lands, so the view auto-updates while the loop runs.

It is a **passive observer**. The dashboard reads the cycle log and nothing else — it has no path to write to, pause, or otherwise control a run. The loop is unaware it exists.

```bash
evolving dashboard [--run <runId>] [--port <port>] [--host <addr>]
```

- `--run` selects the run, resolved exactly as in the other commands: an explicit 8-hex `runId`, or auto-resolved when exactly one run exists (ambiguous otherwise).
- `--port` — TCP port to bind. Default `4317`.
- `--host` — interface to bind. Default `127.0.0.1` (loopback only; see [Remote access](#remote-access)).

The command is long-running and blocks until `Ctrl+C`.

## The cycle log is the source of truth

The dashboard holds no state of its own. Its single input is the run's append-only cycle log at `.evolving/runs/<runId>/log.jsonl` (the same file [`evolving history`](./architecture.md#9-cli-interface--onboarding) reads; see [specification.md §11](./specification.md#11-init-phase-details) for the on-disk layout and [§5](./specification.md#5-log-entry-schema) for the `CycleEntry` schema). Each line is one resolved cycle. The orchestrator appends a line when a cycle resolves; the dashboard notices the new bytes and pushes the entry to every connected browser.

A consequence worth stating: the dashboard updates **per resolved cycle**, not continuously within a cycle. A cycle that is still running (Scout/Worker/Gatekeeper in flight) is not yet in the log, so it is not yet on the page.

## Transport

Updates flow over **Server-Sent Events (SSE)** on Node's built-in `http` server — no external dependency, no build step, and one self-contained HTML page (vanilla JS + the browser-native `EventSource`).

SSE is chosen over WebSockets because the data is strictly one-directional (server → browser), which is exactly a dashboard's shape. The browser's `EventSource` reconnects automatically on drop and resumes via the `Last-Event-ID` header, which the server maps to the log's **byte offset** — so a reconnect replays only newer lines instead of the whole history.

The server **tails the log by polling `fs.stat`**, not `fs.watch`. The loop emits at most one line every few minutes, so a one-second poll is imperceptibly behind, and polling sidesteps `fs.watch`'s cross-platform unreliability and its inability to watch a file that does not exist yet (the log is absent until the first cycle resolves).

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET /` | The single HTML page. |
| `GET /events` | The SSE stream: replays the existing log, then pushes each appended cycle. |
| `GET /healthz` | Liveness probe (`ok`). |

## Remote access

The server binds `127.0.0.1` by default, so it is not reachable from outside the host. To view a run on a remote machine (e.g. a VPS), forward the port over SSH from the viewing machine:

```bash
ssh -N -L 4317:localhost:4317 <user>@<vps-host>   # then open http://localhost:4317
```

This keeps the dashboard off the public internet — the only way in is an authenticated SSH session, which already provides transport encryption. Because the surface is read-only and loopback-bound, it carries no auth or TLS layer of its own; both would only become necessary alongside a non-loopback bind or a future control surface (neither exists).

The startup output prints the exact tunnel command for the chosen port.

## Implementation

- `src/dashboard/server.ts` — the `http` + SSE server: route handling, log tailing, `Last-Event-ID` resume, heartbeat, and socket teardown on shutdown.
- `src/dashboard/html.ts` — the single page, returned as a string.
- `src/cli/dashboard.ts` — the command: resolves the run, starts the server, prints the access hints, and parks until `Ctrl+C`.
