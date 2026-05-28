# 022. `TestResult.success` tolerates non-zero exit when no tests actually failed

**Status:** superseded by [030](./030-exit-code-authoritative-regression-gate.md)

## Context

`runTests` (`src/orchestrator/test-runner.ts`) wraps the user's configured `testing.command` and returns a [`TestResult`](../specification.md#4-test-result-interface) the orchestrator uses at two fixed points per cycle: baseline and post-work. The `success` boolean on that result gates real decisions — a `false` baseline crashes the cycle (`baseline → runtime_error`); a `false` post-work feeds into the Gatekeeper's decision.

Originally `success = exitCode === 0 && !timedOut`. That's the unambiguous read of "did the command succeed?" — and for runners that exit non-zero *only* when a test fails, it's correct.

It is not correct for runners that *also* enforce secondary gates on the same exit code. Concretely:

- **bun** trips exit 1 when per-file coverage falls below the `coverageThreshold` configured in `bunfig.toml`, even with zero failing tests.
- **jest** can exit non-zero on `--maxWorkers` exhaustion, snapshot drift in `--ci` mode, or `testFailureExitCode` overrides.
- **vitest** exits non-zero on `--bail` even when the bailed tests are unrelated to a Worker change.
- Mutation-testing wrappers (stryker, mutmut) gate on mutation score thresholds.
- Pre-test lint runners (`bun test`'s `preload` hook, jest's `globalSetup`) frequently emit non-zero for style violations.

None of these are "a test failed" — they're the host's hygiene contract for human commits, and the orchestrator should not react to them as if a regression occurred. The first failure mode that surfaced this was running `evolving run` against the evolving repo itself: with [ADR 021](./021-allow-git-config-relax-asrt-default.md) in place, baseline tests passed clean (796 / 0 fail), but bun exited 1 because the sandbox-skip of nested-sandbox e2e suites dropped `src/orchestrator/run-cycle.ts` below the 95% per-file coverage floor. The previous `success` rule treated that as a baseline test failure and crashed every cycle. The only workarounds were unacceptable: either disable the user's coverage gate (weakens their host-side guarantee for human commits) or maintain a second sandbox-only bunfig (two-source-of-truth drift trap).

**Project principle this turns on:** evolving adapts to the user's project, not the other way around. A user who wants `evolving run` against their repo should not have to modify their test runner's host-side hygiene contracts to do so.

## Decision

`runTests` computes `success` from BOTH the exit code AND the parsed `passed` / `failed` counts. The rule is documented in [specification.md §4](../specification.md#4-test-result-interface); the short form is:

| Outcome | `success` |
|---|---|
| timed out | false |
| exit 0 | true |
| exit ≠ 0, `passed > 0`, `failed === 0` | **true** (secondary gate trip) |
| exit ≠ 0, otherwise | false |

The `passed > 0` requirement is load-bearing: a runner that crashed before reporting anything (syntax error in a test file, missing dep) leaves `passed = 0` and falls through to `false` — we have no evidence the suite ran.

Coverage continues to flow through `TestResult.coverage` regardless of `success`. The orchestrator's *own* coverage gate (`config.testing.coverageThreshold`) reads that field to drive Scout's behavior — that gate is the right place to react to coverage changes, not the runner's exit code.

## Alternatives considered

- **Require users to disable their runner's secondary gates** (e.g. `coverageThreshold = 0` in `bunfig.toml`). Violates the adapt-to-the-project principle: degrades the user's host-side guarantee for everyone in the project, just so evolving's baseline check can pass. Hard sell.
- **Require users to maintain a sandbox-only runner config** (e.g. `bun test --config=bunfig.sandbox.toml`). Two configs to keep in sync; new project-specific file with reasoning that future readers have to discover; doesn't generalize to jest / vitest / pytest / etc.
- **Add a separate `runnerSecondaryGateTripped: boolean` field** so the orchestrator can decide per-call whether to treat the trip as failure. Wire-format growth; in practice every caller would compute `success || !runnerSecondaryGateTripped` because no one wants to crash on a coverage trip with green tests. Same outcome, more types.
- **Trust the runner's structured exit codes** (e.g. jest emits different codes for "tests failed" vs. "runtime error"). Not portable — bun, vitest, pytest, mocha, ruby's `rake test`, and Go's `go test` all use exit 1 as a catch-all. No cross-runner contract to lean on.

## Consequences

- A test runner that crashes mid-suite without emitting parseable counts (rare but real: a top-level `process.exit(2)` in a helper module) is still treated as failure because `passed > 0` is not satisfied. The fail-closed behavior survives.
- The orchestrator's coverage gate (`config.testing.coverageThreshold`) becomes the *only* coverage signal that crashes a cycle — the runner's own threshold is downgraded to informational (visible in `raw`, ignored for `success`). This is the right split: the runner's threshold is the human's host hygiene policy; evolving's threshold is the agent's test-writing policy. They are about different actors.
- A user who relies on a non-coverage secondary gate (e.g. a `globalSetup` that exits non-zero on stale lockfiles) will see `evolving run` proceed past it without surfacing the gate trip prominently. The trip is still in `TestResult.raw` and reaches the Gatekeeper; we don't print a per-cycle warning. If this becomes a pain point, an obvious follow-up is to emit a one-line "baseline: runner exited N, no test failures parsed — proceeding" notice from the cycle loop.
- This decision is invalidated if test runners standardize on disambiguating exit codes for "test failed" vs. "secondary gate tripped" (unlikely; the conflation has been stable for >10 years across the ecosystem).
