# evolving

> Continuously iterate on a software project with AI agents — autonomously, safely, and measurably.

**Status:** Draft specification. Not yet implemented.

---

## What is this?

Everything is moving and progressing. Software iterates every second, drug research progresses every day, vehicle design evolves every year. **Evolving** harnesses AI agents to continuously iterate and improve a piece of software in the same way — one small, safe, measurable change at a time.

It is a plug-and-play CLI that drops into any repository. You give it a broad goal ("improve code quality", "help attract more users", "add tests", "make the app faster") and it runs a loop that discovers, executes, and gates one change per cycle. Kept cycles become git commits on an isolated `evolving/<tag>` branch. Discarded or crashed cycles leave no trace. The human merges when ready.

## The core loop

```
┌─────────────────────────────────────────────────┐
│                   One Cycle                     │
│                                                 │
│        Scout → Worker → Gatekeeper              │
│                                                 │
│   Input: goal + history     Output: keep/discard│
└─────────────────────────────────────────────────┘
        │                              │
        └──── next cycle reads ────────┘
```

The pipeline is **forward-only**. If something goes wrong, the cycle completes (or crashes), logs the outcome, and the next cycle incorporates that history. Every cycle ends in exactly one of: `keep`, `discard`, `crash`, or `idle`. A kept cycle is a single git commit. A discarded or crashed cycle is reset.

## The agents

Three in-pipeline agents with strict, non-overlapping roles. **No agent that writes code ever evaluates its own output.**

- **Scout** — read-only. Picks the single highest-impact task for this cycle, scopes it to fit one Worker session, and defines a binary, testable success criterion (≤12 words, pass/fail). Thinks like a senior founder with ownership.
- **Worker** — read + write. Executes the task, makes one commit. Does brief pre-write reasoning (list files it will touch, search for callers) before editing.
- **Gatekeeper** — read-only. The adversary. Evaluates the diff against tests, the success criterion, and diff-classifier stats that flag test-weakening. Treats simplification as a positive outcome. Never sees the Worker's self-assessment.

An off-pipeline agent, **Retrospector**, runs only on demand (`evolving retrospect`) and proposes edits to the agent prompts based on log patterns. It never modifies prompts on its own — humans apply suggestions manually.

## Quick start

```bash
npx evolving init [--tag <name>]       # create config, scaffold prompts, check out evolving/<tag> (default main)
npx evolving run  [--tag <name>]       # run the loop indefinitely on the given tag
npx evolving run --once [--tag <name>] # run a single cycle
npx evolving history [--tag <name>]    # show per-cycle outcomes, duration, tokens, coverage trend
npx evolving retrospect [--tag <name>] # analyze recent cycles, propose prompt edits for human review
npx evolving merge [--tag <name>]      # interactive merge of evolving/<tag> into your main branch
```

`evolving init` walks you through setting the goal, boundaries, and runtime backend, then scaffolds everything on a new `evolving/<tag>` branch (tag defaults to `main`). `evolving run` starts the loop. `evolving merge` is how you bring agent work back — the orchestrator never touches your main branch on its own.

Multiple tags can run concurrently on the same repo for A/B prompt experiments or parallel goals. See [decisions/004](wiki/decisions/004-tagged-branches-for-parallel-runs.md).

## Bootstrapping on a project with zero tests

Evolving works on any project, even one with no existing tests. When coverage is below the configured threshold, the orchestrator forces the Scout to pick test-building tasks until the guardrail is in place. Business-logic changes begin only when the project can verify itself.

> The system writes no code until it can verify that code. Tests first, always.

## What a run looks like

Per-phase time budgets (Scout 3m, Worker 9m, Gatekeeper 3m) are ceilings, not averages. In practice, typical cycles complete well inside those caps plus the project's own test-suite duration. Rough calibration:

- **~4–8 minutes per cycle** on a project with a fast test suite; 15–25 minutes on a slow one.
- **~3–8 cycles per hour**, depending almost entirely on test-suite speed.
- **~25–60 cycles overnight** (8-hour run), of which a healthy project typically keeps 30–50%; the rest are discards, crashes, or idles.

You wake up to `evolving history` — a per-cycle table of outcome, duration, tokens, and coverage, plus sparklines for coverage and any configured scalar metrics. The raw log is JSONL if you want to analyze it yourself.

## Safety model

All safety boundaries are enforced programmatically — at the tool level, not by asking agents nicely.

- **Protected paths** reject writes before the agent sees the result.
- **Command whitelist** uses exact match; compound commands (`;`, `&&`, `||`, pipes, backticks) are always rejected.
- **File deletion** is off unless explicitly enabled.
- **Token budgets** — per-cycle ceiling and a lifetime cap.
- **Branch safety** — only operates on the configured `evolving/<tag>` branch, never touches your main branch, never force-pushes, rebases, or amends.
- **Test-integrity guard** — a deterministic diff classifier runs before the Gatekeeper and flags cycles where tests were weakened in the same commit as feature code.
- **No-progress limit** — exits with a warning if too many cycles pass without a keep.

Quality rules (simplification bias, binary criteria, anti-overfitting) are enforced a different way — the Gatekeeper is an adversarial reviewer and rejects work that violates them. Safety failures corrupt state; quality failures cost a cycle. The mechanism matches the blast radius.

## What evolving deliberately does *not* do (v1)

- No multi-repo support — one project per run.
- No PR creation, code review integration, or auto-deployment — the agent commits to a branch; you decide how to integrate.
- No pushing to remote. No touching main.
- No hosted / cloud mode — v1 is a local CLI only.
- No autonomous prompt editing — the Retrospector suggests; humans apply.
- v1 ships with the `claude-cli` runtime only. The interface supports future backends (Anthropic API, OpenAI, etc.) but none are implemented yet.

## Design principles

1. **Forward-only pipeline.** The loop itself is the feedback mechanism.
2. **Measurable, discardable, repeatable.** Every cycle is an atomic unit with a clear outcome.
3. **If it's derivable, don't persist it.** Minimal state on disk.
4. **The human evolves the prompts. The agent evolves the project.**
5. **Enforce safety programmatically; review quality adversarially.** The mechanism matches the blast radius.
6. **Scoped context, not accumulated context.** Each agent gets only what it needs.
7. **The system writes no code until it can verify that code.**
8. **Fully autonomous.** No human handoff mid-loop. If a task fails, move on.
9. **Creative, not mechanical.** The Scout thinks like a senior developer with ownership.
10. **Simple over clever.** The orchestrator is a straightforward state machine. The intelligence lives in the agents and their prompts.

## Specifications

- [Architecture](wiki/architecture.md) — vision, loop, agents, safety model, CLI.
- [Specification](wiki/specification.md) — schemas, pseudocode, config, prompt contracts.
- [Decisions log](wiki/decisions/) — ADRs for non-obvious design choices.

## License

See [LICENSE](LICENSE).
