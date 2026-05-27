import { describe, expect, it } from "bun:test";
import {
  formatExitError,
  formatStderrTail,
  makeResult,
} from "../../../../src/agent-runtime/adapters/result.js";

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

describe("formatExitError", () => {
  it("builds the label/code/reasons message with the stderr tail appended", () => {
    expect(formatExitError("codex exec", 1, "boom", "a\nb")).toBe(
      "codex exec exited 1: boom (stderr: a | b)",
    );
  });

  it("omits the stderr suffix when stderr is blank", () => {
    expect(formatExitError("claude", 2, "timeout", "")).toBe("claude exited 2: timeout");
  });

  it("renders a null exit code", () => {
    expect(formatExitError("claude", null, "no error event", "")).toBe(
      "claude exited null: no error event",
    );
  });
});
