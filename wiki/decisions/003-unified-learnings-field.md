# 003. `learnings` is a required field on every cycle log entry

**Status:** accepted

## Context

The original schema had `learnings?: string` on `DiscardEntry` only. The reasoning: when a cycle is discarded, the diff is reset and the only durable memory of the attempt is whatever the Gatekeeper writes in `learnings`. Keeps don't need it because the commit itself is the lesson.

In practice, this leaves signal on the floor:

- **Keeps** carry their own lessons too — "this pattern worked well; consider it for similar problems" or "this refactor exposed a callsite cluster worth revisiting." These are exactly what the next Scout should be reading.
- **Crashes** carry the densest lessons of all — a typo, an OOM, a tool rejection — and currently get an `error` field that the next Scout doesn't read.
- **Idles** carry the meta-lesson "no generalizable task surfaced from this state" — cluster of consecutive idles is itself a signal worth surfacing.

The `WorkerOutput.notes`, `KeepEntry.description`, and `DiscardEntry.learnings` fields all overlap — three names for "what was learned this cycle, for the next agent's benefit." The fragmentation makes history summarization harder than it needs to be.

## Decision

`learnings: string` is a **required field on every `CycleEntry`** (keep, discard, crash, idle). One to two sentences, written for the next cycle's Scout.

- **Keep:** what worked and where else it might apply. ("Refactor of `parseConfig` simplified two callers — same pattern likely applies to `parseSchema`.")
- **Discard:** what was tried and why it failed. ("Adding the auth guard at the route level 401'd `/public` — guard must be scoped to `/app`.")
- **Crash:** what broke and how to avoid it. ("Renamed `parseConfig` without grep — broke three callers; future renames must search first.")
- **Idle:** why no generalizable task surfaced. ("Coverage met threshold; no quality issues found in current scope — consider widening Scout focus to UX next cycle.")

Producers per status:
- Keep / Discard: from the **Gatekeeper's** output (`GatekeeperOutput.learnings`, now required).
- Crash: synthesized by the **orchestrator** from the captured error and phase. (No agent runs to produce it.)
- Idle: from the **Scout's** output (Scout adds `learnings` to its idle response).

History summarization ([specification.md §8](../specification.md#8-history-summarization-strategy)) is updated: the "things that didn't work" list expands to "things to remember" — a bulleted list of `learnings` from older cycles, preserved preferentially when the summary is truncated.

## Alternatives considered

- **Keep `learnings` on discards only.** Rejected: loses kept-cycle and crash-cycle signal that's strictly cheaper to capture than to re-derive.
- **Three separate fields** (`notes` on Worker, `description` on Keep, `learnings` on Discard). Rejected: this is the status quo and the fragmentation is the problem.
- **Free-text `summary` field that producers fill however they like.** Rejected: ambiguous purpose. The "for the next Scout" framing is what makes the field load-bearing — a generic summary drifts into post-hoc commentary.

## Consequences

**Easier:**
- One canonical narrative-memory field across all entry types. History summarization simplifies.
- The Scout's view of history becomes denser per token — every entry contributes a directed lesson.
- The Retrospector gets a cleaner corpus to cluster on.

**Harder:**
- Crash entries now require the orchestrator to synthesize a sentence from an error message. For most cases this is mechanical (`"Worker phase timed out at 8m — task was too large or stuck in a loop."`); the rule is: short, specific, actionable.
- The `learnings` field on all entries is now required rather than optional. Producer-side uniformity — one author of `learnings` per outcome kind (Gatekeeper for keep/discard, Scout for idle, orchestrator for crash) — is the motivation. Gatekeepers that can't articulate a lesson for a discard probably haven't fully understood why they discarded.

**What would invalidate this:**
- If `learnings` quality on Keep entries proves to be filler ("the change was applied successfully") and provides no real signal to subsequent Scouts, downgrade to optional or remove from Keep specifically.
