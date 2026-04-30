import { describe, expect, test } from "bun:test";
import {
  type CrashCause,
  synthesizeCrashLearnings,
} from "../../../src/agent-runtime/crash-learnings.js";

describe("synthesizeCrashLearnings", () => {
  describe("reason taxonomy", () => {
    test.each([
      [{ kind: "stalled" } as CrashCause, "stalled"],
      [{ kind: "timed_out" } as CrashCause, "timed_out"],
      [{ kind: "token_budget_exhausted" } as CrashCause, "token_budget_exhausted"],
      [
        { kind: "schema_invalid", rawOutput: "{ bad", zodError: "x" } as CrashCause,
        "schema_invalid",
      ],
      [{ kind: "runtime_error", message: "boom" } as CrashCause, "runtime_error"],
    ])("cause %p → reason %p", (cause, reason) => {
      expect(synthesizeCrashLearnings("worker", cause).reason).toBe(reason as never);
    });
  });

  describe("preflight / setup phase: cycle-lifecycle errors", () => {
    test("preflight runtime_error names the offending path", () => {
      const out = synthesizeCrashLearnings("preflight", {
        kind: "runtime_error",
        message: "symlink target outside worktree: /Users/x/.gitconfig",
      });
      expect(out.reason).toBe("runtime_error");
      expect(out.learnings).toContain("Cycle preflight rejected");
      expect(out.learnings).toContain(".gitconfig");
    });

    test("setup runtime_error names the install failure", () => {
      const out = synthesizeCrashLearnings("setup", {
        kind: "runtime_error",
        message: "ENOTFOUND registry.npmjs.org",
      });
      expect(out.reason).toBe("runtime_error");
      expect(out.learnings).toContain("Setup command failed");
      expect(out.learnings).toContain("ENOTFOUND");
    });
  });

  describe("baseline / test phase: project tests are broken", () => {
    test("baseline runtime_error", () => {
      const out = synthesizeCrashLearnings("baseline", {
        kind: "runtime_error",
        message: "ENOENT npm: command not found",
      });
      expect(out.reason).toBe("runtime_error");
      expect(out.learnings).toContain("Test runner crashed");
      expect(out.learnings).toContain("a human should fix");
    });

    test("test phase mirrors baseline", () => {
      const out = synthesizeCrashLearnings("test", { kind: "runtime_error", message: "exit 1" });
      expect(out.learnings).toContain("Test runner crashed");
    });
  });

  describe("schema_invalid", () => {
    test("scout phase cites schema reminder", () => {
      const out = synthesizeCrashLearnings("scout", {
        kind: "schema_invalid",
        rawOutput: "{ not json",
        zodError: "expected boolean, got string",
      });
      expect(out.reason).toBe("schema_invalid");
      expect(out.learnings).toContain("Scout produced malformed output");
      expect(out.learnings).toContain("schema-reminder");
      expect(out.learnings).toContain("expected boolean, got string");
    });

    test("gatekeeper phase cites GatekeeperOutput schema", () => {
      const out = synthesizeCrashLearnings("gatekeeper", {
        kind: "schema_invalid",
        rawOutput: "{}",
        zodError: "missing field 'reason'",
      });
      expect(out.learnings).toContain("Gatekeeper");
      expect(out.learnings).toContain("GatekeeperOutput schema");
    });

    test("worker phase falls through to generic schema sentence", () => {
      const out = synthesizeCrashLearnings("worker", {
        kind: "schema_invalid",
        rawOutput: "{ bad",
        zodError: "missing commitHash",
      });
      expect(out.reason).toBe("schema_invalid");
      expect(out.learnings).toContain("malformed output");
    });
  });

  describe("runtime_error: phase-specific text", () => {
    test("diff-classifier cites testFilePatterns", () => {
      const out = synthesizeCrashLearnings("diff-classifier", {
        kind: "runtime_error",
        message: "unrecognized hunk header",
      });
      expect(out.learnings).toContain("Diff classifier");
      expect(out.learnings).toContain("testFilePatterns");
    });

    test("scout runtime error → transient SDK framing", () => {
      const out = synthesizeCrashLearnings("scout", {
        kind: "runtime_error",
        message: "ECONNRESET",
      });
      expect(out.learnings).toContain("Scout phase failed at runtime");
    });

    test("gatekeeper runtime error → transient SDK framing", () => {
      const out = synthesizeCrashLearnings("gatekeeper", {
        kind: "runtime_error",
        message: "fetch failed",
      });
      expect(out.learnings).toContain("Gatekeeper phase failed at runtime");
    });

    test("worker runtime error → generic crash sentence (no tool-rejection sniffing)", () => {
      // Tool rejections surface as `{ isError: true }` tool results, not
      // runtime exceptions, so this path receives only generic SDK / fs / OS
      // errors. Even a message that *looks* like a tool rejection passes
      // straight through — no regex extracts tool/path/reason.
      const out = synthesizeCrashLearnings("worker", {
        kind: "runtime_error",
        message: "writeFile rejected 'src/auth/login.ts' as a protected path",
      });
      expect(out.reason).toBe("runtime_error");
      expect(out.learnings).toContain("Worker phase crashed");
      expect(out.learnings).toContain("narrow scope");
      // The message is summarized in but no tool-specific learning is synthesized.
      expect(out.learnings).not.toContain("respect boundaries.protectedPaths");
    });

    test("worker generic crash: fallback sentence with truncation", () => {
      const longMsg = "x".repeat(500);
      const out = synthesizeCrashLearnings("worker", {
        kind: "runtime_error",
        message: longMsg,
      });
      expect(out.learnings).toContain("Worker phase crashed");
      expect(out.learnings).toContain("…");
      expect(out.learnings.length).toBeLessThan(longMsg.length);
    });
  });

  describe("stalled", () => {
    test("worker → narrow-scope sentence + 'stalled' phrasing", () => {
      const out = synthesizeCrashLearnings("worker", { kind: "stalled" });
      expect(out.reason).toBe("stalled");
      expect(out.learnings).toContain("Worker phase stalled");
      expect(out.learnings).toContain("inactivity threshold");
    });

    test("scout → phase-named generic sentence", () => {
      const out = synthesizeCrashLearnings("scout", { kind: "stalled" });
      expect(out.learnings).toContain("Scout phase stalled");
    });

    test("gatekeeper → phase-named generic sentence", () => {
      const out = synthesizeCrashLearnings("gatekeeper", { kind: "stalled" });
      expect(out.learnings).toContain("Gatekeeper phase stalled");
    });
  });

  describe("timed_out", () => {
    test("worker timeout → narrow-scope sentence", () => {
      const out = synthesizeCrashLearnings("worker", { kind: "timed_out" });
      expect(out.reason).toBe("timed_out");
      expect(out.learnings).toContain("Worker phase timed out");
      expect(out.learnings).toContain("narrow scope");
    });

    test("scout timeout → phase-named generic sentence", () => {
      const out = synthesizeCrashLearnings("scout", { kind: "timed_out" });
      expect(out.learnings).toContain("Scout phase timed out");
    });

    test("gatekeeper timeout", () => {
      const out = synthesizeCrashLearnings("gatekeeper", { kind: "timed_out" });
      expect(out.learnings).toContain("Gatekeeper phase timed out");
    });
  });

  describe("token_budget_exhausted", () => {
    test("worker → narrow-scope sentence", () => {
      const out = synthesizeCrashLearnings("worker", { kind: "token_budget_exhausted" });
      expect(out.reason).toBe("token_budget_exhausted");
      expect(out.learnings).toContain("Worker phase exceeded token budget");
      expect(out.learnings).toContain("narrow scope");
    });

    test("scout → phase-named generic sentence", () => {
      const out = synthesizeCrashLearnings("scout", { kind: "token_budget_exhausted" });
      expect(out.learnings).toContain("Scout phase exceeded token budget");
    });

    test("gatekeeper → phase-named generic sentence", () => {
      const out = synthesizeCrashLearnings("gatekeeper", { kind: "token_budget_exhausted" });
      expect(out.learnings).toContain("Gatekeeper phase exceeded token budget");
    });
  });

  describe("invariants", () => {
    test("collapses whitespace in summarised messages", () => {
      const out = synthesizeCrashLearnings("diff-classifier", {
        kind: "runtime_error",
        message: "first line\n\n  second\tline",
      });
      expect(out.learnings).toContain("first line second line");
    });

    test("output is one sentence (single trailing punctuation)", () => {
      const out = synthesizeCrashLearnings("scout", {
        kind: "schema_invalid",
        rawOutput: "{}",
        zodError: "x",
      });
      expect(out.learnings.match(/\.[^.]*$/)).not.toBeNull();
    });

    test("deterministic — same input yields same output", () => {
      const cause: CrashCause = { kind: "runtime_error", message: "rate limited" };
      expect(synthesizeCrashLearnings("worker", cause)).toEqual(
        synthesizeCrashLearnings("worker", cause),
      );
    });

    test("exhaustiveness: an unknown cause kind throws loudly", () => {
      // The function's `never` default exists so a future contributor
      // adding a CrashCause variant gets a compile-time AND runtime
      // error rather than a silent `undefined` return. Bypassing the
      // type system here verifies the runtime guard fires.
      const bogus = { kind: "made-up-kind" } as unknown as CrashCause;
      expect(() => synthesizeCrashLearnings("worker", bogus)).toThrow(/unreachable cause kind/);
    });
  });
});
