import { describe, expect, test } from "bun:test";
import {
  GATEKEEPER_PROMPT_DEFAULT,
  PR_WRITER_PROMPT_DEFAULT,
  PROMPT_FILES,
  RETROSPECTOR_PROMPT_DEFAULT,
  SCOUT_PROMPT_DEFAULT,
  WORKER_PROMPT_DEFAULT,
} from "../../../src/agent-runtime/default-prompts.js";

describe("default prompts", () => {
  test("PROMPT_FILES contains exactly the six bundled prompt files", () => {
    expect(Object.keys(PROMPT_FILES).sort()).toEqual([
      "conflict-resolver.md",
      "gatekeeper.md",
      "pr-writer.md",
      "retrospector.md",
      "scout.md",
      "worker.md",
    ]);
  });

  test("scout.md contains every required clause from spec §14", () => {
    const p = SCOUT_PROMPT_DEFAULT;
    // Scope discipline as a hard rule.
    expect(p).toContain("Scope discipline");
    expect(p).toMatch(/single Worker session/i);
    expect(p).toContain("scopeJustification");
    // Anti-overfitting self-check.
    expect(p).toMatch(/if this exact issue disappeared tomorrow/i);
    // Binary success criterion + good/bad examples.
    expect(p).toMatch(/binary.*testable/i);
    expect(p).toContain("≤12 words");
    expect(p).toContain("Improve the parser");
    expect(p).toContain("Refactor auth module for cleaner structure");
    // Idle path.
    expect(p).toContain('kind: "idle"');
    // Verification cost is part of scope (token-budget discipline, §14).
    expect(p).toMatch(/verification cost is part of scope/i);
  });

  test("worker.md contains every required clause from spec §14", () => {
    const p = WORKER_PROMPT_DEFAULT;
    // Pre-write reasoning preamble.
    expect(p).toContain("Pre-write reasoning");
    expect(p).toMatch(/list the files you will touch/i);
    expect(p).toMatch(/search for callers/i);
    // When uncertain → pick + document in notes.
    expect(p).toMatch(/pick one and document/i);
    // Tests for self-correction only.
    expect(p).toMatch(/orchestrator.*authoritative/i);
    // Exactly one commit, allow-empty for already-satisfied tasks.
    expect(p).toMatch(/exactly one commit/i);
    expect(p).toContain("--allow-empty");
    expect(p).toContain("git add <task.where");
    // Commit hygiene: warn against `git commit -am` / `git add -u`, which
    // silently drop new files and pair with the post-Worker worktree-clean
    // assertion in run-cycle.ts.
    expect(p).toMatch(/git commit -am/);
    expect(p).toMatch(/git add -u/);
    expect(p).toMatch(/git status.*must be clean/i);
    // Justify test edits when adding feature code.
    expect(p).toMatch(/justify the test edits/i);
    // Scoped test runs; the orchestrator's configured command is the bar (§14).
    expect(p).toMatch(/scoped to the files your change affects/i);
    expect(p).toMatch(/configured test command/i);
  });

  test("gatekeeper.md contains every required clause from spec §14", () => {
    const p = GATEKEEPER_PROMPT_DEFAULT;
    // Three-stage evaluation in order.
    expect(p).toContain("Criterion check");
    expect(p).toContain("Test-integrity check");
    expect(p).toContain("Diff evaluation");
    // Discard reasons match the spec wording the orchestrator/Retrospector keys on.
    expect(p).toContain("non-binary success criterion");
    expect(p).toContain("test-weakening with feature change");
    // Magnitude-vs-complexity tradeoff guidance.
    expect(p).toMatch(/Clean keep/i);
    expect(p).toMatch(/Simplification keep/i);
    expect(p).toMatch(/Over-engineering discard/i);
    expect(p).toMatch(/Scope-creep discard/i);
    // Scalar metrics: supporting evidence, not hard gate.
    expect(p).toMatch(/supporting evidence, not a hard gate/i);
    // Always populate learnings.
    expect(p).toMatch(/populate.*learnings/i);
  });

  test("PR_WRITER_PROMPT_DEFAULT is non-empty and instructs JSON `{title, body}` output", () => {
    const p = PR_WRITER_PROMPT_DEFAULT;
    // Non-trivial body, starts with markdown heading, newline-terminated.
    expect(p.length).toBeGreaterThan(200);
    expect(p.startsWith("# ")).toBe(true);
    expect(p.endsWith("\n")).toBe(true);
    // Off-pipeline framing, like the retrospector.
    expect(p).toMatch(/off.pipeline/i);
    expect(p).toMatch(/never inside a cycle/i);
    // Explicit JSON output contract — both fields named.
    expect(p).toContain('"title"');
    expect(p).toContain('"body"');
    // Output sections it must produce in the body.
    expect(p).toContain("Commits");
    expect(p).toContain("Test plan");
    // Anti-hallucination clause.
    expect(p).toMatch(/no invented facts|do not invent/i);
    // Title length cap is mentioned so the agent doesn't blow past schema.
    expect(p).toContain("140");
    // Anti-secret-leak instruction (the body is posted publicly).
    expect(p).toMatch(/no secrets/i);
    expect(p).toContain(".env");
    expect(p).toContain(".git/credentials");
    expect(p).toMatch(/mention only the file path|never the contents/i);
    // No stale Markdown placeholders.
    expect(p).not.toContain("TODO");
    expect(p).not.toContain("FIXME");
  });

  test("retrospector.md contains every required clause from spec §14", () => {
    const p = RETROSPECTOR_PROMPT_DEFAULT;
    // Off-pipeline framing.
    expect(p).toMatch(/off.pipeline/i);
    expect(p).toMatch(/never inside a cycle/i);
    // Inputs.
    expect(p).toContain("scout.md");
    expect(p).toContain("worker.md");
    expect(p).toContain("gatekeeper.md");
    // Pattern signals.
    expect(p).toContain("non-binary success criterion");
    expect(p).toContain("test-weakening");
    expect(p).toMatch(/timed_out|token_budget_exhausted/);
    expect(p).toContain('code: "stalled"');
    expect(p).toContain("confusions");
    // Unified diff suggestions with rationale.
    expect(p).toContain("unified diff");
    expect(p).toContain("rationale");
    // Never write files.
    expect(p).toMatch(/cannot.*writeFile|never write/i);
  });

  test("scout/worker/gatekeeper prompts invite optional confusions notes", () => {
    for (const p of [SCOUT_PROMPT_DEFAULT, WORKER_PROMPT_DEFAULT, GATEKEEPER_PROMPT_DEFAULT]) {
      // Heading + optionality + Retrospector framing — three load-bearing
      // pieces that a well-meaning prompt edit might accidentally drop.
      expect(p).toContain("Confusions (optional)");
      expect(p).toMatch(/only when something was actually unclear/i);
      expect(p).toMatch(/Retrospector clusters/i);
      expect(p).toMatch(/optional; omit the field when nothing was confusing/i);
    }
  });

  test("scout/worker/gatekeeper prompts defer the output shape to the preamble schema", () => {
    // The output contract lives in one place: the orchestrator-injected
    // "Output schema" (the JSON Schema generated from the role's Zod type,
    // with per-field descriptions). Role prompts must point at it rather than
    // restate a hand-maintained JSON skeleton that can drift from the schema.
    for (const p of [SCOUT_PROMPT_DEFAULT, WORKER_PROMPT_DEFAULT, GATEKEEPER_PROMPT_DEFAULT]) {
      expect(p).toMatch(/Output schema/);
    }
  });

  test("each prompt is non-trivial (>200 chars) and starts with a markdown heading", () => {
    for (const [name, content] of Object.entries(PROMPT_FILES)) {
      expect(content.length).toBeGreaterThan(200);
      expect(content.startsWith("# ")).toBe(true);
      // Newline-terminated for predictable concatenation by the runtime preamble.
      expect(content.endsWith("\n")).toBe(true);
      // Sanity: no stale Markdown placeholders.
      expect(content).not.toContain("TODO");
      expect(content).not.toContain("FIXME");
      // Doesn't accidentally embed the file's own filename.
      expect(content).not.toContain(`${name} must include`);
    }
  });

  // The default prompts ship as static text (escaped backticks for code
  // samples; no orchestrator-side `${var}` substitution today). This pins
  // that invariant: if anyone introduces sloppy ad-hoc interpolation later
  // — leaving an unresolved literal `${something}` in the file, or a stray
  // `undefined` from a missing variable — this test fails before the
  // corrupted prompt ever ships to a model. See spec §14: substitution
  // happens through typed code in run-agent.ts, never through string-keyed
  // bag interpolation in the prompt files themselves.
  test("default prompt bodies contain no unresolved ${...} placeholders or stray 'undefined'", () => {
    const placeholderRe = /\$\{[A-Za-z_][A-Za-z0-9_.]*\}/;
    for (const [name, content] of Object.entries(PROMPT_FILES)) {
      const m = content.match(placeholderRe);
      if (m) {
        throw new Error(
          `${name} contains an unresolved \${...} placeholder: '${m[0]}' — ` +
            "default prompts must be fully-rendered static text. If template " +
            "substitution is genuinely needed, route it through a typed helper " +
            "that throws on missing keys (see CLAUDE.md / wiki/specification.md §14).",
        );
      }
      expect(content).not.toContain("undefined");
      expect(content).not.toContain("[object Object]");
    }
  });
});
