# 002. Add a deterministic diff classifier as a test-weakening guard

**Status:** accepted

## Context

The Worker has write access to the entire codebase modulo `boundaries.protectedPaths`. Test files are necessarily *not* protected — the system has to be able to add and refactor tests as the project evolves.

This creates a reward-hacking surface: the Worker can satisfy a success criterion of the form "test X passes" by **weakening or deleting test X** in the same commit as the feature change. Without a semantic signal, a cycle that adds 50 lines of feature code while quietly removing five assertions in the same test file looks identical, from the Gatekeeper's view, to one that adds the feature and strengthens the test.

The orchestrator already enforces structural safety (protected paths, command allowlist, branch safety). It does not yet enforce any *semantic* signal about what the Worker did to tests vs code.

## Decision

Add a deterministic, orchestrator-side **diff classifier** that runs after the Worker phase and before the Gatekeeper. It parses the unified diff and emits structured stats — code-vs-test line counts, assertions added/removed, and tests deleted — which the Gatekeeper treats as a test-weakening signal when code grows alongside weakened tests.

The classifier is pure logic, independent of any LLM, and is an orchestrator-side helper — no agent calls it directly.

See [specification.md §5](../specification.md#5-log-entry-schema) for the `DiffStats` shape, [§10](../specification.md#10-configuration-schema) for `boundaries.testFilePatterns`, and [§14](../specification.md#14-default-agent-prompt-contents) for the Gatekeeper's test-integrity rule.

### Implementation split

The classifier is split along a pure/impure seam to keep the test-weakening signal independently verifiable:

- **`src/git/diff-summary.ts`** — impure. Shells out to git plumbing (`diff --numstat -M` for file list + line counts, `diff --diff-filter=D --name-only -M` for the deleted-paths set, `diff -- <path>` per test file for content) and returns a structured `GitDiffSummary`. Integration-tested against real temp git repos. All git invocations carry `--no-optional-locks` so they don't deadlock with concurrent user-initiated git operations in the same repo.
- **`src/diff-classifier/`** — pure. `classifyDiff(summary, testFilePatterns) → DiffStats` consumes a plain-object `GitDiffSummary` and emits the stats the Gatekeeper sees. Unit-tested with fixtures; never touches git or the filesystem.

The `GitDiffSummary` shape is defined once in `src/diff-classifier/index.ts` and imported by the git helper. Each `GitDiffFile` carries a `wasDeleted: boolean` (the only file-level kind distinction the classifier needs — for bumping `testsDeleted`); the A/M/R distinctions git draws are not material to the test-weakening signal. Content diffs (`addedLines`/`removedLines`) are populated **only for test files** — code files only need line counts, saving I/O.

### Test-file detection

`isTestFile(path, patterns)` is a thin wrapper over [picomatch](https://github.com/micromatch/picomatch). Patterns must work as full-path globs — bare directory patterns like `tests/**` only match the repo root and miss nested test directories like `pkg/__tests__/`. Default patterns in [specification.md §10](../specification.md#10-configuration-schema) use the `**/...` prefix so they match at any depth.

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
