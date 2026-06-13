/**
 * The dashboard's single HTML page, returned as a string. Deliberately
 * dependency-free and build-free: one inline stylesheet + one inline script
 * using the browser-native `EventSource`. This mirrors pi-autoresearch's
 * static-HTML approach and keeps the prototype to two source files.
 *
 * The script subscribes to `/events` (SSE), parses each `CycleEntry` JSON line,
 * and appends a row. `EventSource` reconnects automatically on drop and resumes
 * via `Last-Event-ID`, so there is no client-side reconnect logic to maintain.
 */

export function renderDashboardHtml(runId: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>evolving · ${escapeHtml(runId)}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #0d1117; color: #c9d1d9;
  }
  header {
    display: flex; align-items: baseline; gap: 1rem;
    padding: 1rem 1.5rem; border-bottom: 1px solid #21262d;
    position: sticky; top: 0; background: #0d1117;
  }
  header h1 { font-size: 1rem; margin: 0; font-weight: 600; }
  header .run { color: #8b949e; }
  #status { margin-left: auto; font-size: .85rem; }
  #status.live { color: #3fb950; }
  #status.down { color: #f85149; }
  .summary { display: flex; gap: 1.5rem; padding: .75rem 1.5rem; color: #8b949e; flex-wrap: wrap; }
  .summary b { color: #c9d1d9; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .45rem 1.5rem; border-bottom: 1px solid #161b22; white-space: nowrap; }
  th { position: sticky; top: 57px; background: #0d1117; color: #8b949e; font-weight: 500; }
  td.desc { white-space: normal; color: #8b949e; max-width: 40ch; }
  .badge { padding: .1rem .5rem; border-radius: 999px; font-size: .8rem; }
  .keep    { background: #1a4d2e; color: #4ade80; }
  .discard { background: #4d1a1a; color: #f87171; }
  .broke   { background: #5c2d00; color: #fbbf24; }
  .idle    { background: #21262d; color: #8b949e; }
  tr.new { animation: flash 1s ease-out; }
  @keyframes flash { from { background: #1f6feb33; } to { background: transparent; } }
  .empty { padding: 2rem 1.5rem; color: #8b949e; }
</style>
</head>
<body>
<header>
  <h1>evolving</h1>
  <span class="run">run ${escapeHtml(runId)}</span>
  <span id="status">connecting…</span>
</header>
<div class="summary" id="summary"></div>
<table>
  <thead>
    <tr><th>#</th><th>status</th><th>time</th><th>dur</th><th>tokens</th><th>tests</th><th>description / learnings</th></tr>
  </thead>
  <tbody id="rows"></tbody>
</table>
<div class="empty" id="empty">Waiting for the first cycle to complete…</div>

<script>
const rows = document.getElementById("rows");
const empty = document.getElementById("empty");
const statusEl = document.getElementById("status");
const summaryEl = document.getElementById("summary");
const counts = { keep: 0, discard: 0, idle: 0, total: 0 };

// Mirror src/schema/log-entry.ts isCycleCompleted: a discard ran to a verdict
// only for these codes; every other code means the cycle broke before one.
function brokeBeforeVerdict(e) {
  return e.status === "discard" && e.code !== "rejected" && e.code !== "regression";
}

function esc(s) { const d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML; }
function fmtTime(iso) { try { return new Date(iso).toLocaleTimeString(); } catch { return iso || ""; } }
function fmtTokens(t) {
  if (!t) return "—";
  const sum = (t.scout||0) + (t.worker||0) + (t.gatekeeper||0);
  return sum >= 1000 ? (sum/1000).toFixed(1)+"k" : String(sum);
}
function fmtTests(e) {
  const s = e.tests && (e.tests.postWork || e.tests.baseline);
  if (!s) return "—";
  return esc(s.passed + "✓" + (s.failed ? " " + s.failed + "✗" : ""));
}
function renderSummary() {
  summaryEl.innerHTML =
    "<span><b>" + counts.total + "</b> cycles</span>" +
    "<span><b>" + counts.keep + "</b> kept</span>" +
    "<span><b>" + counts.discard + "</b> discarded</span>" +
    "<span><b>" + counts.idle + "</b> idle</span>";
}

function addEntry(e) {
  empty.style.display = "none";
  counts.total++;
  if (counts[e.status] != null) counts[e.status]++;
  renderSummary();

  const tr = document.createElement("tr");
  tr.className = "new";
  // Detail column mirrors src/cli/render-history.ts: a discard that broke
  // before a verdict (or has no task) shows phase/code/reason; a Gatekeeper
  // rejection shows the task; keep shows its description; idle shows learnings.
  const detail = e.status === "keep" ? (e.description || e.task || "")
    : e.status === "idle" ? (e.learnings || "")
    : (brokeBeforeVerdict(e) || !e.task)
      ? "(" + e.phase + " phase: " + e.code + " — " + e.reason + ")"
      : e.task;
  // Failure-origin discards get the amber badge so "broke" reads differently
  // from a clean Gatekeeper rejection.
  const badge = brokeBeforeVerdict(e) ? "broke" : e.status;
  tr.innerHTML =
    "<td>" + esc(e.cycle) + "</td>" +
    '<td><span class="badge ' + esc(badge) + '">' + esc(e.status) + "</span></td>" +
    "<td>" + esc(fmtTime(e.timestamp)) + "</td>" +
    "<td>" + esc(e.duration_s != null ? e.duration_s + "s" : "—") + "</td>" +
    "<td>" + fmtTokens(e.tokens) + "</td>" +
    "<td>" + fmtTests(e) + "</td>" +
    '<td class="desc">' + esc(detail) + "</td>";
  // newest on top
  rows.insertBefore(tr, rows.firstChild);
}

const src = new EventSource("/events");
src.addEventListener("open", () => { statusEl.textContent = "● live"; statusEl.className = "live"; });
src.addEventListener("error", () => { statusEl.textContent = "● reconnecting…"; statusEl.className = "down"; });
src.addEventListener("cycle", (ev) => {
  try { addEntry(JSON.parse(ev.data)); }
  catch (err) { console.error("bad cycle line", err, ev.data); }
});
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
