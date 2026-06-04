# 007. Defer streaming tool-event parsing and the Worker loop detector to v2

**Status:** accepted

> See [runtime.md](../runtime.md) for the tripwires the runtime does use in v1. This ADR records why the streaming + loop-detector path is deferred.

## Context

An earlier draft of [specification.md §3](../specification.md#3-tool-permissions-per-agent) required the Worker's runner to inspect every tool call and text block as the Worker produced them, and to trip the phase on a sliding-window repetition detector (`src/agent-runtime/loop-detector.ts`) at roughly turn 3 of a tight loop. That required the `claude-code` backend to parse Claude Code's `--output-format stream-json` NDJSON events.

Two concerns surfaced:

- **No human consumer.** Streaming's typical justification is a live UI. Evolving runs autonomously; no human reads output mid-turn. In this design, streaming's only value is the loop detector's early trip.
- **Schema is not formally documented.** [anthropics/claude-code#24594](https://github.com/anthropics/claude-code/issues/24594) tracks this. Parsing stream-json is tractable but carries a version-drift maintenance cost.

The Worker phase already has two trip mechanisms independent of streaming: the per-phase wall-clock budget ([specification.md §7](../specification.md#7-time-budget-allocation-defaults), Worker = 9 min by default) and `safety.maxTokensPerCycle`. The loop detector's value over those fallbacks is (a) wall-clock seconds saved by ending earlier and (b) a distinct `loop-detected` crash reason for Retrospector clustering.

## Decision

V1 does not parse streaming tool events and does not run a Worker loop detector. Worker crash reasons collapse to `timed out`, `exceeded token budget`, or the propagated agent error — there is no `loop-detected` reason.

## Alternatives considered

- **Ship streaming + loop detector in v1.** Rejected: adds NDJSON parsing, a stream-schema adapter, and a subprocess-kill path to the runtime. For personal-use runs where tight loops are rare and wall-clock bounds the loss at one Worker budget (~9 minutes of tokens), the complexity outweighs the saving.
- **Parse the final JSON and run the detector post-hoc on the full message list.** Recovers the distinct crash-reason signal without streaming, but cannot deliver the detector's primary value (early termination). Carries the maintenance cost of reviving the code without the benefit that motivated it.

## Consequences

**Easier:**
- The `claude-code` adapter consumes a single final JSON object per phase. No NDJSON parser, no partial-event handling, no version-drift surface on the stream schema.

**Harder:**
- A Worker stuck in a tight loop burns up to its full wall-clock budget before the orchestrator notices (~9 min by default), instead of tripping at ~3 turns. Token economics absorb the waste.
- Retrospector has no distinct `loop-detected` crash cluster. Tight-loop Worker timeouts are indistinguishable from legitimately-large tasks at the log-entry level in v1.

**What would invalidate this:**
- If `crash: worker (timed out)` becomes a frequent outcome and spot-inspection of those cycles' messages shows tight repetition, restore streaming + the loop detector as originally specified. `src/agent-runtime/loop-detector.ts` is already in tree; the adapter changes are internal.
