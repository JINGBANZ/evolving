# 005. Scalar metrics as secondary Gatekeeper signals

**Status:** accepted

## Context

The Gatekeeper's current decision surface is binary: pass/fail tests, the binary success criterion, `DiffStats` test-integrity flags, and prose judgment on the diff. The only scalar tracked anywhere in the pipeline is **coverage**, and it is used as a gating guardrail (below-threshold → constrain Scout to test tasks), not as a per-cycle progress signal.

This leaves a real gap:

- A cycle that keeps tests green while doubling bundle size, adding 500 lines of dead code, or tanking a benchmark passes the Gatekeeper on equal footing with a lean simplification. The simplification bias rests entirely on prose-level judgment of the diff.
- Many projects have an obvious numeric proxy for "did this make the codebase healthier": LOC, lint-warning count, type-error count, bundle size, p95 latency, Lighthouse score. None are available to the Gatekeeper today.
- `evolving history` shows a coverage sparkline but no other trend — a user running evolving overnight cannot see "is the code getting smaller, faster, cleaner" at a glance, only "are tests passing and is coverage up."

Karpathy's autoresearch runs a minimal version of this idea: one scalar (`val_bpb`), keep-if-improved. That's too narrow for evolving's general-purpose scope, but the underlying shape — every cycle lands a numeric delta on the same axis — is worth borrowing.

## Decision

Introduce a `metrics` block in `evolving.config.json`: a map of named scalars, each defined by a command that prints a number, plus an **optional** direction. Metrics with `direction` set are *directional* (the Gatekeeper weighs regressions as suspicion against a keep); metrics without `direction` are *observational* (trend-rendered in `evolving history`, not fed into Gatekeeper logic). `loc` and `coverage` are default-on built-ins.

Metric commands run at baseline and post-work under the same command-whitelist machinery as `runCommand`. A command that fails or produces non-numeric output records `null` and the cycle continues — metric failures never crash.

The Gatekeeper treats directional scalars as **supporting evidence, not a hard gate**. The binary success criterion and test integrity remain the primary gate.

See [specification.md §5](../specification.md#5-log-entry-schema) for `ScalarStats`, [§10](../specification.md#10-configuration-schema) for the `metrics` config shape, [§12](../specification.md#12-evolving-history-output) for the history sparkline rendering, and [§14](../specification.md#14-default-agent-prompt-contents) for the Gatekeeper's scalar-weighing clause.

## Alternatives considered

- **Scalar as a hard gate (auto-discard on any regression).** Rejected: noisy metrics (Lighthouse, any benchmark) produce false discards, and hard gates on multiple scalars push cycles toward metric-chasing — the Goodhart failure mode. Soft signal preserves the binary success criterion as the primary gate.
- **Fixed direction for every metric (LOC is always "lower").** Rejected: volume metrics (LOC, bundle size, dep count) legitimately grow on feature-add cycles and shrink on refactor cycles. A fixed direction would mark every feature cycle as "scalar regressed" and raise false suspicion with the Gatekeeper. The optional-direction shape cleanly separates the quality-aggregate case from the volume case.
- **Scout declares expected direction per metric per task (e.g., `{loc: "up"}` for a feature).** More powerful — the Gatekeeper could then check actual vs expected — but couples Scout output schema to metrics config and adds a new failure mode (Scout mis-declares direction). Deferred; revisit if observational metrics prove to leak too much useful signal that would be recoverable with per-task expectations.
- **Sentinel value (`"-"` / `"neutral"` / `"observability"`) instead of omitting `direction`.** Rejected: absence of a preference is most precisely encoded as absence of the field. A sentinel adds a third enum value that the Gatekeeper logic would have to branch on (`if direction === "-"`), and opaque values (`"-"`) force readers to look up meaning every time.
- **Ship one fixed set of built-in metrics, no user config.** Too narrow: a Next.js app and a Rust CLI value different axes. Users must be able to plug in project-specific scalars.
- **No built-ins, fully user-configured.** Too much friction — LOC is a project-agnostic signal aligned with the existing simplification bias. Shipping it default-on sets the cultural floor that every cycle lands a numeric delta.
- **Use scalars to drive the Scout (pick tasks to improve the laggiest metric).** Rejected for v1: couples Scout's task selection to metric quality, increases Goodhart risk, and is hard to walk back once users depend on it. Can be revisited once we have operational data on how noisy project-configured scalars are.
- **Run Lighthouse every cycle without sampling.** Rejected: ~60s per run × 2 runs/cycle = ~13–22% per-cycle tax for one metric on a 9-minute Worker budget. Sampling gives the trend without the tax.

## Consequences

**Easier:**
- Gatekeeper has structured numeric hooks for simplification judgment rather than prose-only reasoning.
- `evolving history` can show multi-axis progress — the user sees "coverage +3, LOC -120, lint -8" at a glance.
- Retrospector gains a new pattern surface: "last 20 cycles show LOC trending up while success-criterion pass rate stays flat" implies Scouts are picking accretive rather than structural tasks.

**Harder:**
- One more config section users may misconfigure; one more failure mode (command crashes, non-numeric output). Mitigated by treating metric failure as `null`, never cycle-fatal.
- Metric commands run under the orchestrator's wall clock — if a user configures a slow metric without sampling, per-cycle time grows. Documentation must flag this and recommend sampling for anything >10s.
- Built-in `loc` introduces an optional dependency (`tokei`/`cloc`) users may not have. Handled by graceful degradation, not failure.

**What would invalidate this:**
- If the Gatekeeper, despite "secondary signal" framing, starts over-discarding on scalar regressions — pull the scalar out of the Gatekeeper's input and demote it to observability-only (shown in `evolving history`, not given to agents). The signal becomes a read-out, not a rule.
- If users in practice almost always configure the same 3–4 scalars (e.g., LOC, lint, bundle), promote those to default-on built-ins and shrink the user-config surface.
