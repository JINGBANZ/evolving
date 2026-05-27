# 029. Group helpers by concern, not one function per file

**Status:** accepted

## Context

Small shared helpers had accreted one-function-per-file: `error-message.ts`, `errno-code.ts`, `string-summarize.ts`, `is-record.ts`, `number-or.ts`, `string-or.ts`, `stderr-tail.ts`, `agent-result.ts`, `assert-git-error.ts` — each a single 1–15 line export. Extracting a duplicated inline pattern (an error-to-string cast, an errno-code read, an `AgentResult` literal) reliably produced a brand-new file plus a colocated test, so the helper surface grew a file per extraction.

This fragments the tree (a reader must open nine files to see helpers that share two or three concerns), makes import blocks long, and gives no home for "the next string helper" other than "another new file." It is also the same fragmentation failure the wiki conventions warn against for documentation, applied to code.

## Decision

Group helpers by **concern**, one module per concern, rather than one file per function.

- **Cross-cutting helpers that no single domain owns** live in `src/util/<concern>.ts`:
  - `util/errors.ts` — `errorMessage`, `errnoCode` (read info out of a caught `unknown`).
  - `util/strings.ts` — `summarize` (string shaping).
  - `util/coerce.ts` — `isRecord`, `numberOr`, `stringOr` (narrow `unknown` to a typed value with a fallback).
- **Helpers that belong to one domain** live with the module that owns their type, not in `util/`:
  - `assertGitError` is in `git/run-git.ts`, beside the `GitError` it guards.
  - `makeResult` and `formatStderrTail` are in `agent-runtime/adapters/result.ts`, the adapters' subprocess-result concern.

To extend: add a function to the existing module whose concern it shares. Create a new file only when a genuinely new concern arrives — the same "promote when earned, don't pre-decompose" rule the wiki applies to pages.

Tests mirror the source module (`tests/unit/util/errors.test.ts`, `tests/unit/util/coerce.test.ts`, …) and live under `tests/`, never colocated with source.

## Alternatives considered

- **Keep one-function-per-file.** Maximizes per-file cohesion and makes a function trivially greppable by filename, but produces the fragmentation above and offers no natural home for the next helper. Rejected.
- **A single `util/index.ts` junk drawer.** Fewer files, but a grab-bag with no concern boundary — it only defers the organization problem and grows monotonically. Rejected in favor of concern-named modules.
- **Push the domain helpers into `util/` too** (a `util/git.ts`, `util/agent.ts`). Rejected: a helper that depends on `GitError` or `AgentResult` is not domain-agnostic; colocating it with its type keeps the dependency direction clean and avoids `util/` importing from feature modules.
