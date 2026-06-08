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
});
