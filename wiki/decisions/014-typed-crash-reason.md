# 014. Typed `crashReason` taxonomy alongside human `error` and `learnings`

**Status:** accepted (amended by [032](./032-merge-crash-into-discard.md) — the taxonomy now lives on `DiscardEntry` as `code`, after `crash` was merged into `discard`)

## Context

`CrashEntry` carried two strings about *why* a cycle crashed:

- `error` — short message like `"agent runtime timed out"` or `"token budget exceeded after Worker phase"`.
- `learnings` — sentence written for the next Scout, derived from the error message via pattern-matching inside `synthesizeCrashLearnings(phase, error)`.

Two problems with strings only:

1. **Re-parsing for clustering.** The Retrospector wants to group crashes by category — "we keep timing out", "we keep producing malformed output", "the gateway is flaky." With only `error: string` and a phase, the classifier has to re-implement the same regex sniffing the orchestrator already did at the throw site.
2. **Lossy round-trip.** Throw sites already had structured info (`runtimeStatus: "timeout"`, `kind: "schema-failed"`, `safety.maxTokensPerCycle` exceeded), then collapsed it into a string, then `synthesizeCrashLearnings` tried to recover the structure via pattern-matching. The TODO in `crash-learnings.ts` flagged this exact loss: *"the orchestrator's throw sites all have the structured info already; we just don't have a channel to receive it yet."*

## Decision

`CrashEntry` gains a required `crashReason: CrashReason` field with five values:

- `stalled` — runtime detected event-stream inactivity past its threshold and aborted (claude-code backend; see [`runtime.md`](../runtime.md) Tripwires).
- `timed_out` — runtime's abort timer fired (wall-clock budget elapsed regardless of activity).
- `token_budget_exhausted` — `safety.maxTokensPerCycle` crossed after a phase returned.
- `schema_invalid` — agent's structured output failed Zod validation even after the one-shot retry.
- `runtime_error` — anything else: SDK error, baseline-test exit non-zero, gateway flake, unexpected exception inside the loop.

`error: string` and `learnings: string` stay as-is. The three fields divide the work cleanly:

| Field         | Audience                 | Stable?          |
| ------------- | ------------------------ | ---------------- |
| `crashReason` | machine — Retrospector, dashboards, alerts | yes — closed enum |
| `error`       | human — debugging        | no — message bytes |
| `learnings`   | next Scout               | no — sentence    |

The orchestrator constructs a `CrashCause` discriminated union at each throw site and passes it to `synthesizeCrashLearnings(phase, cause)`, which returns `{ reason, learnings }` together. No string sniffing anywhere in the classifier path — dispatch is keyed strictly on `(phase, cause.kind)`. If a future producer (e.g. a tool rejection promoted to a hard crash) needs a more specific learning sentence, it gets a typed `CrashCause` kind, not a regex on `runtime_error.message`.

## Alternatives considered

- **Keep `error: string` only; have the Retrospector re-classify on read.** Rejected: duplicates the dispatch logic at every reader, and a string field is a fragile join key — message wording drift breaks cluster identity.
- **Replace `error: string` with structured cause persisted directly.** Rejected: callers / dashboards / log readers benefit from a one-glance human field. Two fields with one well-defined responsibility each is cleaner than one field doing both jobs.
- **Add `tool_violation` as a distinct reason.** Deferred: the orchestrator currently never throws on a tool rejection — the agent gets a tool-error result and decides what to do. If tool rejections later become hard crashes, this enum extends; until then, listing a value with no producer would lie about what the system can emit.

## Consequences

**Easier:**
- Retrospector clusters become trivial: `groupBy(entry.crashReason)` separates the five shapes without regex. The default Retrospector prompt instructs the agent to cluster on `crashReason`, not on the free-form `error` string.
- `evolving history` renders the typed taxonomy (`(<phase> phase: <crashReason> — <error>)`) so dashboards and humans can both read the row without parsing prose.
- Future cause kinds (e.g. a `tool_violation` if tool rejections become hard crashes) are purely additive — add the enum value, the cause kind, and a switch arm.

**Harder:**
- The schema is stricter. Old crash entries written before this change lack `crashReason` and will be skipped by `loadHistory` as malformed — counted but not surfaced. Acceptable in this project's v0 phase; the alternative (optional field with on-read backfill) trades one wire-format for two and amplifies drift.

**What would invalidate this:**
- If the four-value enum proves too coarse — e.g., `runtime_error` becomes a catch-all that the Retrospector can't sub-cluster meaningfully — split it into more specific values (e.g., `gateway_error`, `baseline_test_failure`, `parse_error`). The principle stays: machine taxonomy in `crashReason`, free text in `error`.
