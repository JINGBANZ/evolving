# 027. Carry the previous cycle's baseline measurement forward

**Status:** accepted

## Context

Every cycle opens by measuring its checkpoint tree — baseline tests, scalar metrics, and built-in LOC — shared by the Scout (orientation) and the Gatekeeper (baseline-vs-post-work comparison). But that tree is, in the common case, a tree a previous step already measured:

- On a **keep**, the cycle commits new work; the next cycle's checkpoint *is* that new commit, whose post-work tree the keeping cycle already measured.
- On a **discard / idle / crash-after-baseline**, nothing is committed; the next cycle's checkpoint is the same commit the just-finished cycle already measured at its own baseline.
- At run start, the one-shot baseline preflight measures the tree, and then cycle 1's baseline measures the identical tree again — a guaranteed duplicate.

Re-running the suite against an unchanged tree adds a second flaky execution of the same tests on the same code, with no new information.

## Decision

Reuse the prior step's measurement as the next cycle's baseline whenever the cycle's checkpoint tree is provably unchanged, rather than re-running. The reuse is guarded by commit-equality (`carried.commit === checkpoint`), no-reinstall this cycle, and — for metrics — per-metric sampling alignment, so a sampled-out or carried-`null` metric always falls back to a fresh run rather than resurrecting a stale value.

`runCycle` consumes an externalized `carriedBaseline` and emits the next carry via `onBaselineCaptured`. The run loop shuttles it between iterations, and the preflight seeds cycle 1.

See [specification.md §6](../specification.md#6-orchestrator-pseudocode) for where the reuse sits in the cycle.

## Alternatives considered

- **Change `runCycle`'s return type to carry the next baseline.** Rejected: threading a second value out of the return breaks ~40 test call sites and couples every caller to the carry shape.
- **A stateful baseline-cache object threaded through the orchestrator.** Rejected: fights `runCycle`'s stateless "consumes externalized deps, returns a `CycleEntry`" design — the cache would own mutable cross-cycle state the function deliberately doesn't.
- **Carry metric values across sampled cycles** (reuse a metric even when this cycle wouldn't sample it). Rejected: would resurrect a value for a cycle that was supposed to skip the metric, violating the "never a stale value" guarantee from [ADR 005](./005-scalar-metrics.md)'s sampling design.

## Consequences

**Easier / better:**
- One fewer execution of the same suite against the same tree per cycle — removes a redundant flaky run.
- Contract-invariant: the Scout's inputs, the Gatekeeper's baseline-vs-post-work comparison, and the log entries are byte-identical whether the baseline was freshly measured or carried.

**Harder:**
- A correctness-sensitive guard set (commit-equality, no-reinstall, per-metric sampling alignment). A reinstall changes the installed dependencies without changing the commit, so the no-reinstall guard is load-bearing.

**What would invalidate this:**
- If baseline measurement ever became cheap and deterministic (no flakiness, negligible runtime), the duplication would stop mattering and a fresh run every cycle would be the simpler default.
- A `baseline.success === false` measurement is never forwarded; if a future change needed to carry failed baselines, the forward guard would have to be revisited.
