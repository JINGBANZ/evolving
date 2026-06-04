# 032. Merge `crash` into `discard`; the failure taxonomy becomes the discard `code`

**Status:** accepted (amends [014](./014-typed-crash-reason.md))

## Context

A cycle resolved into one of four statuses: `keep`, `discard`, `crash`, `idle`. `crash` and `discard` were distinct entry shapes but behaved identically everywhere it mattered:

- The run loop treats every non-`keep` status the same — `keep` resets the no-progress counter, and `crash` / `discard` / `idle` all increment it. There is no "halt on crash" path.
- Both `crash` and `discard` reset the working tree to the checkpoint and leave no commit. Neither carries forward.

The only real differences were in the entry's shape and how it read in `evolving history`. `CrashEntry` carried `phase`, the typed `crashReason` ([ADR 014](./014-typed-crash-reason.md)), and a free-form `error`; `DiscardEntry` carried `task`, a free-form `reason`, and `diffStats`. Keeping two terminal statuses for what is, operationally, one outcome ("this cycle produced nothing we kept") added a status to every switch, footer, and summary for no behavioral gain.

## Decision

`crash` is removed as a status. A cycle failure is now a **failure-origin discard**. The terminal statuses are `keep`, `discard`, `idle`.

`DiscardEntry` gains a typed `code: DiscardCode` and absorbs the crash shape:

- `code` — the machine-readable category the Retrospector clusters on. Two Gatekeeper-path values (`rejected`, `regression`) plus the five former `crashReason` values (`stalled`, `timed_out`, `token_budget_exhausted`, `schema_invalid`, `runtime_error`).
- `task` becomes nullable (a failure before the Scout has no task).
- `reason` stays the free-form context string — the Gatekeeper's rejection text, or the failure's error message.
- `phase` records where the cycle resolved to discard (`"gatekeeper"` for a verdict; the failing phase otherwise). Required — every cycle tracks its phase before it can resolve.
- `diffStats?` becomes optional — present on a Gatekeeper-path discard, absent on a failure (no candidate survived).

`code` and `reason` are complementary: `code` is the stable taxonomy for clustering; `reason` is the human detail. `synthesizeCrashLearnings` is unchanged in spirit — it still classifies a structured `CrashCause` at each throw site — but returns a `code` (the failure subset of `DiscardCode`) instead of a standalone `crashReason`. The split into a `rejected` vs `regression` code is free: the orchestrator already separates those two cases at the single discard call site (the deterministic regression gate of [ADR 030](./030-exit-code-authoritative-regression-gate.md) vs the Gatekeeper's verdict), so no string-sniffing is introduced.

Renderers (`evolving history`, the rolling history summary) decide whether to show a discard's task or its failure detail by testing `isCycleCompleted(code)` — for a cycle that broke before a verdict, the label `(<phase> phase: <code> — <reason>)` renders (preserving the old crash row); for a completed cycle (Gatekeeper verdict), the Scout's task renders.

## Alternatives considered

- **Keep `crash` as a fourth status.** The status quo. Two terminal statuses for one operational outcome; every switch, footer, and the Retrospector prompt carry a `crash` arm that adds nothing the discard arm couldn't.
- **Fold crashes into discard but drop the typed taxonomy** (free-form `reason` only). Loses the machine-readable clustering signal [ADR 014](./014-typed-crash-reason.md) added — the Retrospector would re-parse prose to group "we keep timing out". Rejected: the `code` field keeps that signal at no cost.
- **One shared `rejected` code for all Gatekeeper-path discards.** Smaller enum, but throws away the regression-vs-judgement distinction the call site already has for free. `regression` is a distinct, cheap cluster ("the agent keeps shipping regressions"), so it earns its own code.
- **Classify the "non-binary success criterion" discard into its own code.** Rejected — that distinction is a value of the Gatekeeper's free-form `reason`, and turning it into a `code` would require string-sniffing the Gatekeeper output, which the spec forbids.

## Consequences

- The cycle has three terminal statuses; switches and the discriminated union shrink. `idle` is unaffected ([ADR 023](./023-idle-status-for-interrupted-cycles.md) still holds — an interrupted cycle is `idle`, not a failure-origin discard, so it does not pollute failure-`code` clustering).
- The Retrospector clusters discards on `code`; the five failure values it relied on under [ADR 014](./014-typed-crash-reason.md) survive verbatim, just relocated onto `discard`.
- A failure-origin discard with a task (e.g. `schema_invalid` on the gatekeeper) still renders its failure detail rather than the task, because the renderers key on `code`, not on `task === null`.
- No control-flow, safety-limit, or git-semantics change — the merge is schema + display + prompt only. The draft status of the project (no persisted production logs) means no log migration is required.
