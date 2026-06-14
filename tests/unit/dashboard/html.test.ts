import { describe, expect, test } from "bun:test";
import { renderDashboardHtml } from "../../../src/dashboard/html.js";

describe("renderDashboardHtml", () => {
  test("returns a standalone HTML document wired to the SSE endpoint", () => {
    const html = renderDashboardHtml("deadbeef");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    // The page must subscribe to /events via the native EventSource so the
    // browser reconnects/resumes for free — no client-side socket code.
    expect(html).toContain('new EventSource("/events")');
    expect(html).toContain('addEventListener("cycle"');
    // No external assets: the prototype is dependency- and build-free.
    expect(html).not.toContain("<script src=");
    expect(html).not.toContain("<link ");
  });

  test("shows the run id in the header", () => {
    expect(renderDashboardHtml("abc12345")).toContain("abc12345");
  });

  test("HTML-escapes the run id so it cannot break out of the markup", () => {
    const html = renderDashboardHtml('<img src=x onerror="alert(1)">&"');
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&quot;");
  });

  test("renders cycles from the real schema — no stale crash status/fields", () => {
    // The client JS isn't executed here (no DOM), so this is a drift guard at
    // the source level: the schema (src/schema/log-entry.ts) is keep/discard/
    // idle with no `crash` status and no `error`/`crashReason` fields (ADR 032
    // folded crashes into `discard`). The page must render the discard contract
    // (phase/code/reason), mirroring src/cli/render-history.ts — not the
    // removed crash shape.
    const html = renderDashboardHtml("deadbeef");
    expect(html).not.toContain("crashReason");
    expect(html).not.toContain("counts.crash"); // the always-0 crash counter
    expect(html).not.toMatch(/status\s*===\s*"crash"/);
    expect(html).toContain("e.phase");
    expect(html).toContain("e.code");
    expect(html).toContain("e.reason");
  });
});
