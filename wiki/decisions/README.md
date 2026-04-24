# Decisions

An append-only log of non-obvious design choices. Each file captures **why** a decision was made, what alternatives were rejected, and what would invalidate it. The core wiki pages (`architecture.md`, `specification.md`) describe *what* the system does; decisions describe *why* it does it that way.

## When to add a decision

Add an ADR when a choice is:

- **Non-obvious.** A reader of the code could reasonably ask "why didn't you do X instead?"
- **Load-bearing.** Something else in the design would change if this choice were reversed.
- **Hard to recover.** Explored alternatives, rejected reasons, or domain constraints would be expensive to rediscover.

Don't add an ADR for trivial preferences, style choices, or things the code already makes obvious.

## File naming

`NNN-short-slug.md`, zero-padded, monotonically increasing. Example: `001-binary-success-criteria.md`.

Numbers don't reset, don't skip, don't get reused. A superseded ADR stays in place; its successor references it explicitly.

## Page format

```markdown
# NNN. Short title

**Status:** accepted | superseded by [NNN](./NNN-other.md)

## Context
What was the situation? What forces were in play?

## Decision
What did we choose? Stated plainly.

## Alternatives considered
Brief notes on what was rejected and why. One or two sentences each.

## Consequences
What does this make easier, harder, or impossible? What would invalidate this decision?
```

Keep each ADR short — one screen if possible. If it needs to be long, it probably belongs in the spec, not here.

## Superseding, not deleting

When a decision is reversed, write a new ADR that supersedes the old one. Update the old ADR's `Status` line to point at the new one. Never delete — the reasoning matters even when the outcome changes.

## Current decisions

- [001 — Drop the Planner; pipeline becomes Scout → Worker → Gatekeeper](./001-drop-planner.md)
- [002 — Add a deterministic diff classifier as a test-weakening guard](./002-diff-classifier.md)
- [003 — `learnings` is a required field on every cycle log entry](./003-unified-learnings-field.md)
- [004 — Tagged branch naming (`evolving/<run-tag>`) for parallel runs](./004-tagged-branches-for-parallel-runs.md)
- [005 — Scalar metrics as secondary Gatekeeper signals](./005-scalar-metrics.md)
