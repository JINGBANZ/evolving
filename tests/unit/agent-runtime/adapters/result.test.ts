import { describe, expect, it } from "bun:test";
import { formatStderrTail, makeResult } from "../../../../src/agent-runtime/adapters/result.js";

describe("makeResult", () => {
  it("assembles the AgentResult fields verbatim", () => {
    const result = makeResult(Date.now(), "hello", 42, "ok");
    expect(result.output).toBe("hello");
    expect(result.tokensUsed).toBe(42);
    expect(result.status).toBe("ok");
  });

  it("computes durationMs as elapsed time since startedAt", () => {
    const startedAt = Date.now() - 1000;
    const result = makeResult(startedAt, "", 0, "timeout");
    expect(result.durationMs).toBeGreaterThanOrEqual(1000);
  });

  it("preserves each status value", () => {
    for (const status of ["ok", "stalled", "timeout", "error", "aborted"] as const) {
      expect(makeResult(Date.now(), "", 0, status).status).toBe(status);
    }
  });
});

describe("formatStderrTail", () => {
  it("returns an empty string when stderr is blank", () => {
    expect(formatStderrTail("")).toBe("");
    expect(formatStderrTail("   \n  ")).toBe("");
  });

  it("joins the last three lines into a parenthetical suffix", () => {
    expect(formatStderrTail("a\nb\nc\nd")).toBe(" (stderr: b | c | d)");
  });

  it("includes a single line as-is", () => {
    expect(formatStderrTail("only")).toBe(" (stderr: only)");
  });
});
