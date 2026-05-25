# 023. Two-stage Ctrl+C; `idle` reused for caller-interrupted cycles

**Status:** accepted

## Context

`evolving run` is a long-running loop. Users need a way to interrupt it cleanly — stopping after the current cycle, not mid-agent. They also need a hard path for when they want out immediately and don't want to wait. Service managers (systemd, launchd, supervisor) need the same guarantees but have no concept of "polite first signal."

Two distinct questions needed answering:

1. **What signal protocol does `evolving run` use for graceful vs. hard stop?**
2. **What log entry does an interrupted cycle produce?**

Both have non-obvious alternatives.

### Signal protocol

The naive approach is to treat every SIGINT as a hard abort — kill the child immediately. The problem: a Worker phase can be 9 minutes long. Killing it mid-edit leaves the worktree dirty (uncommitted changes), forces a `git reset --hard`, and produces no log entry. Users who accidentally press Ctrl+C during a cycle lose the work in progress and get no useful history entry. The typical developer intent on a first Ctrl+C is "stop after this cycle," not "kill everything now."

### Log entry for an interrupted cycle

An interrupted cycle produces no commit (the Worker may not have finished). Candidate statuses:

- **`crash`** — wrong signal. A crash means the orchestrator encountered an unexpected failure: schema invalid, runtime error, unhandled exception. Interrupted means the user chose to stop. Retrospector clusters `crash` entries to detect systemic problems; attributing interrupts to crash would pollute that signal.
- **New `interrupted` status** — clean semantics but adds a 5th top-level status to every consumer: `evolving history` rendering, Retrospector clustering, `CycleEntryBase`, `CrashReason`, `synthesizeCrashLearnings`, status-count displays, and any external tools that parse `evolving.log.jsonl`. The implementation and test changes would be substantial.
- **`idle`** — already means "no commit produced this cycle." The distinguishing detail (why no commit) lives in `learnings`, not in the top-level status. An interrupted cycle is factually idle: no task was committed, no state changed durably.

## Decision

**Signal protocol: two-stage Ctrl+C.**

- **First SIGINT (graceful):** set `interrupted`; let the in-flight cycle complete on its own (keep / discard / idle / crash). The loop boundary check exits naturally after the cycle finishes. The worktree is not reset. No safety-net timer.
- **Second SIGINT (hard abort):** abort the top-level `AbortController` (`runAbort`). The signal propagates through `CycleDeps.signal` into every agent adapter and `SandboxManager.spawn` call. The cycle short-circuits to an `IdleEntry` (see below). The `finally` block runs `scrubBareRepoPlants` then `git reset --hard <currentCheckpoint>`. An 8-second `.unref()`'d `process.exit(130)` safety net is armed (`HARD_ABORT_GRACE_MS = 8_000`); the natural unwind normally exits first.
- **Third+ SIGINT:** re-entrancy guard — swallowed silently.
- **SIGTERM:** always hard — service managers have no "polite" gesture.

**Agent child runs in its own process group.** The first-stage "let the cycle finish" behavior is only physically possible because the agent CLI is spawned **`detached`** (a new process group — see `src/agent-runtime/adapters/spawn.ts`). A terminal Ctrl+C is delivered by the OS to evolving's *entire foreground process group*; if the agent shared that group it would receive SIGINT directly and exit on the **first** Ctrl+C — and since the agent CLI traps SIGINT and exits 0 without emitting a result event, the adapter would misread that clean exit as a `runtime_error` crash rather than a graceful finish. Detaching the child means the agent is torn down only by the explicit `runAbort` signal (second SIGINT / SIGTERM), which the adapter chains to the child and which the agent CLI forwards to its own subprocesses — the same teardown path the SIGTERM hard-abort already relies on.

**Log entry: reuse `idle`.**

An interrupted cycle records an `IdleEntry` with a `learnings` string that identifies the phase: `"cycle interrupted by caller during worker phase; no commit produced."` This widens `idle`'s prior meaning (previously only: "Scout returned no task") without adding a new top-level status. The `learnings` string is the distinguishing signal; the Retrospector can filter on it when needed.

The reset scope is `git reset --hard <checkpoint>`. `git clean` is never called — untracked files (editor scratch, `.env`, build artifacts) survive the reset unchanged.

The full behavioral contract is documented in [specification.md §9](../specification.md#9-concurrency--locking).

## Alternatives considered

- **Single-stage Ctrl+C (always hard):** kills mid-cycle edits, forces reset, loses the work in progress. Bad default UX for the common "I want to stop after this cycle" intent.
- **New `interrupted` log status:** cleaner semantics but high blast radius — 5th top-level status touches every consumer (history renderer, Retrospector, schema, learnings synthesizer, external log parsers). The cost is not justified when `idle` + a distinct `learnings` string achieves the same observability.
- **`crash` for interrupted cycles:** wrong taxonomy — crashes are unexpected failures; interrupts are explicit user choices. Pollutes Retrospector crash clustering.
- **15-second safety-net timeout (instead of 8 s):** too long; a user who presses Ctrl+C twice wants out quickly. 8 seconds is generous enough for a normal cleanup path (one `git reset --hard` plus lock release) and short enough to not feel stuck.
- **No safety-net timer:** a wedged adapter (e.g., stuck waiting for a hung subprocess after SIGTERM) would strand the process permanently. The `.unref()`'d timer is a cheap guard.

## Consequences

- **`idle` entry count** in `evolving history` and the Retrospector's status-count aggregations now includes both "Scout found nothing" and "user cancelled." The distinction is visible in the `learnings` field, not in the top-level status. The Retrospector's cluster-on-idle logic may need a filter if interrupted cycles become frequent — add it when evidence warrants.
- **The signal handler code** (`src/cli/run.ts` → `makeProcessSignalHandler` / `SignalHandlers.onSignal`) is the canonical source for the two-stage protocol; this ADR documents the rationale, not the implementation detail.
- **This ADR is invalidated** if a future chunk adds an explicit `interrupted` status to the log schema (acceptable if downstream consumers accumulate enough cases where the distinction matters at the schema level).
