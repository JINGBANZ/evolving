import { describe, expect, test } from "bun:test";
import type { ViolationEvent } from "../../../src/sandbox/violations.js";
import { parseAsrtEvent, summarizeViolations } from "../../../src/sandbox/violations.js";
import { violationSummary } from "../../../src/schema/log-entry.js";

const ev = (
  path: string,
  category: ViolationEvent["category"] = "read",
  ts = "t",
  syscall = "open",
): ViolationEvent => ({ syscall, path, category, ts });

describe("summarizeViolations", () => {
  test("empty events array returns total 0 and no entries", () => {
    const s = summarizeViolations([], { homePath: "/Users/x" });
    expect(s).toEqual({ total: 0, topDeniedPaths: [] });
    // Schema accepts empty result.
    expect(() => violationSummary.parse(s)).not.toThrow();
  });

  test("counts and ranks; collapses sibling files in credential roots only", () => {
    const events: ViolationEvent[] = [
      { syscall: "open", path: "/Users/x/.ssh/id_rsa", category: "read", ts: "t1" },
      { syscall: "open", path: "/Users/x/.ssh/known_hosts", category: "read", ts: "t2" },
      { syscall: "open", path: "/etc/shadow", category: "read", ts: "t3" },
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.total).toBe(3);
    expect(s.topDeniedPaths.find((p) => p.path === "~/.ssh/")?.count).toBe(2);
    expect(s.topDeniedPaths.find((p) => p.path === "/etc/shadow")?.count).toBe(1);
  });

  test("does NOT collapse arbitrary deep paths outside credential roots", () => {
    const events: ViolationEvent[] = [ev("/etc/foo", "read", "t1"), ev("/etc/bar", "read", "t2")];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.total).toBe(2);
    const paths = s.topDeniedPaths.map((p) => p.path).sort();
    expect(paths).toEqual(["/etc/bar", "/etc/foo"]);
  });

  test("single event in .ssh collapses to ~/.ssh/", () => {
    const s = summarizeViolations([ev("/Users/x/.ssh/id_rsa")], { homePath: "/Users/x" });
    expect(s.topDeniedPaths).toEqual([{ path: "~/.ssh/", count: 1, syscallCategory: "read" }]);
  });

  test("siblings in .aws and .config/gh both collapse", () => {
    const events: ViolationEvent[] = [
      ev("/Users/x/.aws/credentials", "read", "t1"),
      ev("/Users/x/.aws/config", "read", "t2"),
      ev("/Users/x/.config/gh/hosts.yml", "read", "t3"),
      ev("/Users/x/.config/gh/state.yml", "read", "t4"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.total).toBe(4);
    expect(s.topDeniedPaths.find((p) => p.path === "~/.aws/")?.count).toBe(2);
    expect(s.topDeniedPaths.find((p) => p.path === "~/.config/gh/")?.count).toBe(2);
  });

  test("identical path repeated increments the same entry", () => {
    const events: ViolationEvent[] = [
      ev("/var/log/foo", "read", "t1"),
      ev("/var/log/foo", "read", "t2"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.topDeniedPaths).toEqual([{ path: "/var/log/foo", count: 2, syscallCategory: "read" }]);
  });

  test("path under home but not in a credential root maps to ~/<rel>", () => {
    const s = summarizeViolations([ev("/Users/x/projects/code.ts")], { homePath: "/Users/x" });
    expect(s.topDeniedPaths[0]?.path).toBe("~/projects/code.ts");
  });

  test("path outside home is returned unchanged", () => {
    const s = summarizeViolations([ev("/etc/passwd")], { homePath: "/Users/x" });
    expect(s.topDeniedPaths[0]?.path).toBe("/etc/passwd");
  });

  test("sibling sharing a name prefix with home is not collapsed under ~", () => {
    const s = summarizeViolations([ev("/Users/x-backup/.aws/creds")], { homePath: "/Users/x" });
    expect(s.topDeniedPaths[0]?.path).toBe("/Users/x-backup/.aws/creds");
  });

  test("network-category event with hostname-shaped path passes through unchanged", () => {
    const s = summarizeViolations([ev("example.com", "network", "t1", "connect")], {
      homePath: "/Users/x",
    });
    expect(s.topDeniedPaths).toEqual([
      { path: "example.com", count: 1, syscallCategory: "network" },
    ]);
  });

  test("six distinct events: only top 5 are returned", () => {
    const events: ViolationEvent[] = [
      ev("/a", "read", "t1"),
      ev("/b", "read", "t2"),
      ev("/c", "read", "t3"),
      ev("/d", "read", "t4"),
      ev("/e", "read", "t5"),
      ev("/f", "read", "t6"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.total).toBe(6);
    expect(s.topDeniedPaths).toHaveLength(5);
  });

  test("entries are sorted by descending count", () => {
    const events: ViolationEvent[] = [
      ev("/a", "read", "t1"),
      ev("/b", "read", "t2"),
      ev("/b", "read", "t3"),
      ev("/c", "read", "t4"),
      ev("/c", "read", "t5"),
      ev("/c", "read", "t6"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(s.topDeniedPaths.map((p) => [p.path, p.count])).toEqual([
      ["/c", 3],
      ["/b", 2],
      ["/a", 1],
    ]);
  });

  test("first event's category wins for collapsed paths", () => {
    const events: ViolationEvent[] = [
      ev("/Users/x/.ssh/id_rsa", "read", "t1"),
      ev("/Users/x/.ssh/known_hosts", "write", "t2"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    const entry = s.topDeniedPaths.find((p) => p.path === "~/.ssh/");
    expect(entry?.syscallCategory).toBe("read");
    expect(entry?.count).toBe(2);
  });

  test("homePath without trailing slash works as documented", () => {
    const s = summarizeViolations([ev("/Users/x/.ssh/id_rsa")], { homePath: "/Users/x" });
    expect(s.topDeniedPaths[0]?.path).toBe("~/.ssh/");
  });

  test("output validates against violationSummary schema", () => {
    const events: ViolationEvent[] = [
      ev("/Users/x/.ssh/id_rsa", "read", "t1"),
      ev("/etc/shadow", "read", "t2"),
      ev("/Users/x/.aws/credentials", "write", "t3"),
    ];
    const s = summarizeViolations(events, { homePath: "/Users/x" });
    expect(() => violationSummary.parse(s)).not.toThrow();
  });
});

describe("parseAsrtEvent", () => {
  const ts = new Date("2026-05-01T12:34:56.000Z");

  test("extracts the path from a macOS sandbox-exec file-read-data line", () => {
    const e = parseAsrtEvent({
      line: "zsh(123) deny(1) file-read-data /etc/passwd",
      timestamp: ts,
    });
    expect(e.path).toBe("/etc/passwd");
    expect(e.category).toBe("read");
    expect(e.syscall).toBe("file-read-data");
    expect(e.ts).toBe("2026-05-01T12:34:56.000Z");
  });

  test("write actions categorize as write", () => {
    const e = parseAsrtEvent({
      line: "cat(7) deny(1) file-write-create /usr/local/bin/foo",
      timestamp: ts,
    });
    expect(e.category).toBe("write");
    expect(e.path).toBe("/usr/local/bin/foo");
  });

  test("process-exec maps to exec category", () => {
    const e = parseAsrtEvent({ line: "sh(8) deny(1) process-exec /bin/true", timestamp: ts });
    expect(e.category).toBe("exec");
    expect(e.path).toBe("/bin/true");
  });

  test("network-outbound extracts the remote host", () => {
    const e = parseAsrtEvent({
      line: 'curl(9) deny(1) network-outbound (remote tcp "evil.example.com:443")',
      timestamp: ts,
    });
    expect(e.category).toBe("network");
    expect(e.path).toBe("evil.example.com");
  });

  test("string timestamps pass through unchanged", () => {
    const e = parseAsrtEvent({ line: "x deny file-read-data /a", timestamp: "raw-string" });
    expect(e.ts).toBe("raw-string");
  });

  test("attaches command as the argv[0] surface for downstream readers", () => {
    const e = parseAsrtEvent({
      line: "sh deny file-read-data /etc/passwd",
      command: "cat /etc/passwd",
      timestamp: ts,
    });
    expect(e.argv).toEqual(["cat /etc/passwd"]);
  });

  test("opaque lines with no extractable path use the entire line as the path", () => {
    const e = parseAsrtEvent({
      line: "completely-opaque deny event with no path",
      timestamp: ts,
    });
    expect(e.path).toBe("completely-opaque deny event with no path");
    expect(e.category).toBe("other");
    expect(e.syscall).toBe("other");
  });

  test("handles paths embedded inside parentheses or quotes", () => {
    const e = parseAsrtEvent({
      line: '(deny file-read-data (subpath "/private/etc/ssh"))',
      timestamp: ts,
    });
    expect(e.path).toBe("/private/etc/ssh");
    expect(e.category).toBe("read");
  });
});
