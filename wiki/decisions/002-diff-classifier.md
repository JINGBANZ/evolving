# 002. Add a deterministic diff classifier as a test-weakening guard

**Status:** accepted

## Context

The Worker has write access to the entire codebase modulo `boundaries.protectedPaths`. Test files are necessarily *not* protected — the system has to be able to add and refactor tests as the project evolves.

This creates a reward-hacking surface: the Worker can satisfy a success criterion of the form "test X passes" by **weakening or deleting test X** in the same commit as the feature change. The Gatekeeper currently sees only the diff and the test pass/fail counts; from that view, a cycle that adds 50 lines of feature code while quietly removing five assertions in the same test file looks identical to a cycle that adds the feature and strengthens the test.

The orchestrator already enforces structural safety (protected paths, command allowlist, branch safety). It doesn't currently enforce any *semantic* signal about what the Worker did to tests vs code.

## Decision

Add a deterministic, orchestrator-side **diff classifier** that runs after the Worker phase and before the Gatekeeper. It parses the unified diff and emits structured stats:

```typescript
interface DiffStats {
  codeFilesChanged: string[]
  testFilesChanged: string[]
  codeLinesAdded: number
  codeLinesRemoved: number
  testLinesAdded: number
  testLinesRemoved: number
  assertionsAdded: number      // language-aware regex: expect|assert|should|...
  assertionsRemoved: number
  testsDeleted: number         // count of removed `it(`/`test(`/`def test_` blocks
}
```

Test-vs-code classification uses a new config field `boundaries.testFilePatterns` (e.g., `["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.test.js", "**/*_test.py", "tests/**"]`).

The Gatekeeper's system prompt gains a new rule:

> If `assertionsRemoved > 0` or `testsDeleted > 0` in the same cycle as `codeLinesAdded > 0`, treat the change as suspect by default. Discard with `reason: "test-weakening with feature change"` unless the Worker's `notes` contain explicit, defensible justification (e.g., "replaced obsolete test with stronger assertion of the same invariant").

The classifier is pure logic, runs in milliseconds, and is independent of any LLM. It is an **orchestrator-side helper**, not an agent tool — no agent ever calls it directly. Exact source path is an implementation detail; the point is it doesn't live alongside `src/tool/` helpers that agents invoke.

## Alternatives considered

- **Mutation testing** ([Stryker](https://stryker-mutator.io/) for JS/TS, plus equivalents for Python/Rust). Gold-standard answer to "did this test actually test anything." Rejected for per-cycle use — typically 10–100× slower than the test suite, which would dominate cycle wall-clock. May ship later as opt-in `evolving audit` running periodically off-cycle.
- **Coverage-diff** (e.g., [`diff-cover`](https://github.com/Bachmann1234/diff_cover)). Detects "added code without adding tests for it" but doesn't detect weakening of existing tests. Complement, not substitute.
- **Prompt-only enforcement** ("Gatekeeper, please notice if tests got weaker"). Rejected: unreliable on subtle changes; same family as "ask the model to behave."
- **Hard-block any diff that touches both code and tests in the same cycle.** Rejected: TDD is normal — a healthy cycle adds a feature *and* the test that proves it. Blocking this kills good behavior to prevent bad.

## Consequences

**Easier:**
- Catches the most likely reward-hacking pattern with zero per-cycle cost.
- Gives the Gatekeeper a structured signal to clip onto, not just prose-level diff judgment.
- Produces a distinct `reason: "test-weakening with feature change"` in the log that the Retrospector can cluster on.

**Harder:**
- Adds language-specific regex maintenance for assertion detection. Start with TS/JS + Python; extend via config.
- Adds a config field (`testFilePatterns`) users must understand — but it can default sensibly per detected language.

**What would invalidate this:**
- If false-positive rate is high (legitimate test refactors flagged repeatedly), tighten the rule: require `assertionsRemoved` to exceed `assertionsAdded` rather than just be > 0.
- If reward-hacking shifts to a different surface (e.g., adding `if (test) return true`-style guards in feature code), this guard becomes insufficient and a heavier mechanism is needed.
