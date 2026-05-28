# 030. Test-runner exit code is authoritative; keep is gated on a baseline-relative regression

**Status:** accepted (supersedes [022](./022-test-runner-success-tolerates-secondary-gates.md))

## Context

[ADR 022](./022-test-runner-success-tolerates-secondary-gates.md) made `TestResult.success` *tolerate* a non-zero runner exit when the suite ran and reported no failures, so a coverage-threshold trip (bun exit 1, zero failing tests) would not crash a cycle. The orchestrator's own `config.testing.coverageThreshold` (a global percentage) was meant to be the place coverage was enforced.

That split produced two coverage contracts that disagree, and a real escape:

- A refactor extracted covered lines out of `src/persistence/load-history.ts` into a shared helper, shrinking the file's denominator so a long-standing untested line crossed bun's **per-file 95%** floor (94.44%). In-sandbox `bun test` exited 1 with `0 fail`. Under 022 the Gatekeeper kept the cycle. The host **pre-push hook** — which runs the same `bun test` — then rejected the push. The loop manufactured a commit its own gate rejects.
- The orchestrator gate (`coverageThreshold = 80`, **global**, only a Scout nudge — never a keep/discard gate) cannot see a single-file dip and is calibrated differently from the runner. Two authorities, one of them blind to the failure mode.

022's motivating fear — that an absolute "exit ≠ 0 → fail" rule crashes every cycle when running `evolving` against itself (the sandbox skips nested e2e, dropping `run-cycle.ts` coverage below the floor) — is real but was mis-diagnosed as a reason to *ignore* the exit code. It is actually a reason to read the exit code **relative to a baseline**, plus a piece of **repo hygiene** (the e2e-only files belong in `coveragePathIgnorePatterns`, exactly as `run.ts` already is — `run-cycle.ts` was an oversight).

Evolving must work against **any** repo, so the gate cannot depend on a coverage report format (lcov, etc.) or on parsing a runner's summary. The only universally reliable signal from "run the configured test command" is its **exit code**.

## Decision

The configured test command's **exit code is authoritative**. `runTests` reports the honest verdict (`success = exit 0 && !timedOut && !aborted`), reverting 022's leniency. The keep decision is gated on a **baseline-relative regression**, deterministically enforced by the orchestrator (not left to Gatekeeper judgement, in the spirit of the [diff classifier](./002-diff-classifier.md)):

- **Baseline green → post-work must stay green.** Any new non-zero exit — a failed test *or* the repo's own secondary gate (coverage, lint-in-test, …) — is a regression → **discard**. No coverage parsing; the runner's own contract is honored, whatever it is.
- **Baseline red but the suite ran** (`passed > 0`) → **climb-toward-green**: do not crash. Steer the Scout to prioritize getting the command back to exit 0; keep only if the cycle introduces no new test failures. Across cycles the verdict climbs to green, after which the green-baseline rule applies. A finer coverage regression cannot be localized from a binary exit code while the baseline is already red — that pathological case (a repo whose clean tree fails its own command in-sandbox) falls back to CI/host as the backstop.
- **Baseline could not run** (`passed === 0`, command crashed/not found) → genuine `runtime_error` crash. (022's `passed > 0` discriminator survives, repurposed to separate "ran but red" from "couldn't run".)

The orchestrator's parallel coverage gate is removed: `config.testing.coverageThreshold`, its schema field, the init scaffold, and the Scout-constraint derived from it. The runner's exit code is the single coverage authority. The parsed `coverage` number stays **best-effort and observability-only** (the `evolving history` trend/sparkline); it is never decision-load-bearing.

Precise rules live in [specification.md §4](../specification.md#4-test-result-interface).

## Alternatives considered

- **Per-file coverage gate via lcov.** Accurate and immune to the perpetual-red baseline, but depends on a coverage report format most repos don't emit. Violates the adapt-to-any-project principle. Rejected.
- **Keep 022 (tolerate the trip), enforce only the orchestrator's global threshold.** This is the status quo that produced the escape: global can't see a per-file dip, and it is a second contract that drifts from the runner's.
- **Absolute "exit ≠ 0 → discard" with no baseline.** Crashes every cycle when running evolving against itself (perpetual-red baseline). The baseline-relative read is what makes the exit code usable.
- **Leave the regression call to the Gatekeeper agent.** Non-deterministic; the agent kept the load-history cycle in the first place. A deterministic override is the guard.

## Consequences

- A kept commit can no longer introduce a new exit-code failure relative to a green baseline — closing the load-history class for any normal repo, with zero coverage-format dependency.
- Running evolving against itself requires the e2e-only files (`run-cycle.ts`, alongside the already-excluded `run.ts`) to sit in `coveragePathIgnorePatterns`, and the small non-e2e `manager.ts` gap to be closed, so a clean in-sandbox tree exits 0. With that, evolving-on-evolving becomes a green-baseline case and the generic gate catches the load-history class there too.
- The irreducible residual: a **logic** regression in code exercised **only** by a real-sandbox e2e suite is invisible in-sandbox (the test is skipped) and caught only by the host/CI run. The sandbox structurally cannot run those, so the human merge gate (`evolving pr` → pre-push hook) remains the correct backstop for that narrow class.
- Removing the orchestrator coverage threshold means a repo whose runner does **not** enforce coverage gets no automatic test-writing pressure; that intent now belongs in the project goal, not a hardcoded global default. Consistent with "evolving adapts to the project".
- This decision is invalidated if a portable, universally-available per-file coverage signal emerges, which would let the loop enforce the host's per-file contract directly even on a red baseline.
