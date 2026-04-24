# 005. Scalar metrics as secondary Gatekeeper signals

**Status:** accepted

## Context

The Gatekeeper's current decision surface is binary: pass/fail tests, the binary success criterion, `DiffStats` test-integrity flags, and prose judgment on the diff. The only scalar tracked anywhere in the pipeline is **coverage**, and it is used as a gating guardrail (below-threshold → constrain Scout to test tasks), not as a per-cycle progress signal.

This leaves a real gap:

- A cycle that keeps tests green while doubling bundle size, adding 500 lines of dead code, or tanking a benchmark passes the Gatekeeper on equal footing with a lean simplification. The simplification bias in `gatekeeper.md` rests entirely on prose-level judgment of the diff.
- Many projects have an obvious numeric proxy for "did this make the codebase healthier": LOC, lint-warning count, type-error count, bundle size, p95 latency, Lighthouse score. None of these are available to the Gatekeeper today.
- `evolving history` shows a coverage sparkline but no other trend, so a user running evolving overnight cannot see "is the code getting smaller, faster, cleaner" at a glance — only "are tests passing and is coverage up."

Karpathy's autoresearch runs a minimal version of this idea: one scalar (`val_bpb`), keep-if-improved. That's too narrow for evolving's general-purpose scope, but the underlying shape — every cycle lands a numeric delta on the same axis — is worth borrowing.

## Decision

Introduce a `metrics` block in `evolving.config.json`. Each entry is a named scalar defined by a command that prints a number, plus an **optional** direction:

```json
"metrics": {
  "loc":        { "command": "tokei --output json src | jq .Total.code" },
  "lint":       { "command": "npm run lint:count --silent",              "direction": "lower" },
  "lighthouse": { "command": "node scripts/lighthouse.mjs",              "direction": "higher", "sampleEveryNCycles": 10 }
}
```

**Directional vs observational metrics.** Metrics split into two kinds:

- **Directional** (`direction: "lower"` or `"higher"`) — quality aggregates whose good direction is task-independent: coverage, lint-warning count, type-error count, Lighthouse score, p95 latency, benchmark ms. Regressing these is a signal regardless of what the Scout picked.
- **Observational** (direction omitted) — volume metrics whose good direction depends on the task: LOC, bundle size, dep count, file count. A feature legitimately grows them; a refactor legitimately shrinks them. They are captured and trend-rendered in `evolving history` for long-run drift awareness, but are not fed into the Gatekeeper's weighing logic — a fixed direction would false-signal on whichever side isn't happening this cycle.

The absence of the `direction` field is the observational signal — no sentinel value like `"neutral"` or `"-"`. This keeps the Gatekeeper logic as "if direction is defined, weigh the delta; otherwise skip," with no special enum case.

**Orchestrator behavior:**

- Runs each metric command at **baseline** (cycle start) and **post-work** (after Worker, before Gatekeeper). Both values and the delta are captured in the log entry.
- Metric commands execute under the same command-whitelist machinery as `runCommand` (compound commands rejected; exact string match to allowlist). A metric command is implicitly added to `allowedCommands` when declared in `metrics`.
- If a metric command exits non-zero or prints non-numeric output, the value is recorded as `null` and the orchestrator continues. A metric failure never crashes the cycle.
- `sampleEveryNCycles: N` runs the metric only on cycles where `cycleNumber % N === 0`. Between samples, the value is `null` and treated as unchanged by the Gatekeeper. This is the escape valve for expensive metrics like Lighthouse (~30–60s, needs a running server).

**Built-in default-on metrics (zero user config):**

- `coverage` — already exists, directional (`higher` better), promoted into the `metrics` surface for uniform display and history.
- `loc` — observational (no direction), computed via `tokei` with `cloc` as fallback. If neither is on PATH at cycle start, the orchestrator logs "LOC metric unavailable — `brew install tokei` to enable" once per run and omits the metric; it does not fail the cycle.

**Gatekeeper input extension.** The Gatekeeper receives a new `scalarStats` object:

```typescript
interface ScalarStats {
  [metricName: string]: {
    baseline: number | null
    postWork: number | null
    direction?: "lower" | "higher"   // omitted = observational; not weighed by Gatekeeper
    improved: boolean | null          // null if direction omitted or either endpoint is null
  }
}
```

**Gatekeeper prompt addition (secondary signal, not a veto):**

> Directional scalar metrics (those with a declared direction) are supporting evidence, not a hard gate. A regression on a directional scalar raises suspicion weight against a keep, but does not by itself force a discard — scalars are noisy (Lighthouse ±5, benchmark jitter) and binary success criteria plus test integrity remain the primary gate. When multiple directional scalars regress alongside a marginal success-criterion pass, lean toward discard. When directional scalars improve alongside equal functionality, lean toward keep and set `simplification: true`. Observational scalars (no declared direction, e.g. LOC) are informational only — do not weigh their delta.

**Log entry extension.** `CycleEntryBase` gains `metrics?: ScalarStats`, preserved on keep and discard so the Retrospector and `evolving history` can trend them.

**`evolving history` extension.** One sparkline per defined metric, rendered under the coverage line. No other rendering changes.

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
