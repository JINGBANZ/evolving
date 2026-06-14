# Decisions

An append-only log of non-obvious design choices. Each file captures **why** a decision was made, what alternatives were rejected, and what would invalidate it. The core wiki pages (`architecture.md`, `specification.md`, and other pages under `wiki/`) describe *what the system is and how it works*; decisions describe *why we chose this approach over the alternatives we considered*.

## When to add a decision

Add an ADR when a choice is:

- **Non-obvious.** A reader of the code could reasonably ask "why didn't you do X instead?"
- **Load-bearing.** Something else in the design would change if this choice were reversed.
- **Hard to recover.** Explored alternatives, rejected reasons, or domain constraints would be expensive to rediscover.

Don't add an ADR for trivial preferences, style choices, or things the code already makes obvious.

**Keep it proportional to the change.** A small, local change — a CI flag, a config tweak, a dependency swap — does not warrant an ADR just because a choice was involved, even a defensible one. If the diff is self-explanatory and reversing it is cheap, skip the ADR and let the commit or PR carry the context. ADRs are for choices that are load-bearing **and** whose rationale would be expensive to rediscover. Flooding the log with tiny decisions buries the genuinely load-bearing ones. A durable operational fact (e.g. a one-time external setup step) can live as a short note in [`status.md`](../status.md) instead.

## What NOT to capture in an ADR

- **How the system works.** Implementation details, APIs, invocation shapes, module layouts, config schemas — these belong in wiki pages. A future contributor asking "how does X work?" should find the answer in the wiki, not by reading ADRs.
- **Change narration.** "We used to do A; now we do B" is history. It belongs in an ADR only as *Context* for the *why* — never as a substitute for updating the wiki's present-tense description.
- **Concrete test:** if you deleted the ADR file tomorrow, would a contributor still be able to understand how the system works by reading the wiki? If no, the ADR is carrying load that belongs in the wiki.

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
What did we choose? State it plainly. If the chosen approach has significant "how it works" detail, describe it in a wiki page and link to that page here — don't duplicate.

## Alternatives considered
Brief notes on what was rejected and why. One or two sentences each.

## Consequences
What does this make easier, harder, or impossible? What would invalidate this decision?
```

Keep each ADR short — one screen if possible. If the decision grows long, that usually means the "how it works" content has leaked in; move it to a wiki page and leave the ADR with just the decision, alternatives, and consequences.

## Superseding, not deleting

When a decision is reversed, write a new ADR that supersedes the old one. Update the old ADR's `Status` line to point at the new one. Never delete — the reasoning matters even when the outcome changes.

## Current decisions

- [001 — Drop the Planner; pipeline becomes Scout → Worker → Gatekeeper](./001-drop-planner.md)
- [002 — Add a deterministic diff classifier as a test-weakening guard](./002-diff-classifier.md)
- [003 — `learnings` is a required field on every cycle log entry](./003-unified-learnings-field.md)
- [004 — Tagged branch naming (`evolving/<run-tag>`) for parallel runs](./004-tagged-branches-for-parallel-runs.md) (superseded by 016)
- [005 — Scalar metrics as secondary Gatekeeper signals](./005-scalar-metrics.md)
- [006 — Runtime adapter disables Claude Code built-in tools; exposes the spec's toolset via an in-process MCP server](./006-runtime-adapter.md) (superseded by 018)
- [007 — Defer streaming tool-event parsing and the Worker loop detector to v2](./007-defer-streaming-and-loop-detector.md)
- [008 — Evolving ships as a CLI-only ESM npm package targeting Node ≥20](./008-npm-package-shape.md)
- [009 — Quality gates: Biome + Husky + lint-staged + Bun test, 95% coverage floor](./009-quality-gates.md)
- [010 — Path-scope check is symlink-aware via `realpath`, not lexical-only](./010-symlink-aware-path-scope.md)
- [011 — `.git/` mutation block matches any path segment, not just the top level](./011-git-segment-rejection-at-any-depth.md)
- [012 — Metric commands cannot be shell pipelines; user-config `loc` is not a thing](./012-no-compound-metric-commands.md)
- [013 — The `ai-sdk` runtime backend uses Vercel AI SDK in-process, not a subagent CLI](./013-ai-sdk-runtime.md) (superseded by 018; backend removed by 034)
- [014 — Typed `crashReason` taxonomy alongside human `error` and `learnings`](./014-typed-crash-reason.md) (amended by 032)
- [015 — Worktree-isolated agent operation replaces tool-level safety boundaries](./015-worktree-sandbox-architecture.md)
- [016 — Random-suffixed worktree branches for parallel runs (supersedes 004)](./016-random-suffixed-runs.md)
- [017 — `@anthropic-ai/sandbox-runtime` for OS process isolation](./017-asrt-process-sandbox.md)
- [018 — Agent adapters bring their own tools; orchestrator scopes via invocation flags](./018-adapters-bring-their-own-tools.md)
- [019 — claude-code adapter relies on Claude Code's host tools and sandbox; drops the Agent SDK](./019-claude-code-sandbox-supersedes-runcommand.md)
- [020 — Sandbox `$HOME` and `$TMPDIR` live outside the worktree (per-run state dir)](./020-sandbox-home-tmp-outside-worktree.md)
- [021 — Set `allowGitConfig: true` on the ASRT profile so test-suite `git init` works under sandbox](./021-allow-git-config-relax-asrt-default.md)
- [022 — `TestResult.success` tolerates non-zero exit when no tests actually failed](./022-test-runner-success-tolerates-secondary-gates.md) (superseded by 030)
- [023 — Two-stage Ctrl+C; `idle` reused for caller-interrupted cycles](./023-idle-status-for-interrupted-cycles.md)
- [024 — Shell out to `gh pr create` rather than calling the GitHub REST API directly](./024-gh-cli-for-pr-creation.md)
- [025 — Rebase + LLM-driven conflict resolution inside `evolving pr`](./025-rebase-and-conflict-resolution-in-pr.md)
- [026 — Move the per-repo config under `.evolving/`](./026-config-under-dot-evolving.md)
- [027 — Carry the previous cycle's baseline measurement forward when the tree is provably unchanged](./027-baseline-carry-forward.md)
- [028 — Clean the managed worktree at preflight so every cycle starts pristine](./028-clean-managed-worktree-on-reset.md)
- [029 — Group helpers by concern, not one function per file](./029-grouped-helper-modules.md)
- [030 — Test-runner exit code is authoritative; keep is gated on a baseline-relative regression (supersedes 022)](./030-exit-code-authoritative-regression-gate.md)
- [031 — Automated releases via release-please + gated OIDC publish](./031-release-please-automation.md)
- [032 — Merge `crash` into `discard`; the failure taxonomy becomes the discard `code` (amends 014)](./032-merge-crash-into-discard.md)
- [033 — Agent-driven `evolving init` (scripted loop, CLI-owned config write)](./033-agent-driven-init.md)
- [034 — Remove the `ai-sdk` runtime backend (supersedes 013)](./034-remove-ai-sdk-backend.md)
- [035 — Per-phase skills by directory convention, loaded natively (no prompt injection)](./035-skills-per-phase-convention.md)
