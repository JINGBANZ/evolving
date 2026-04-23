# 001. Drop the Planner; pipeline becomes Scout → Worker → Gatekeeper

**Status:** accepted

## Context

The original pipeline had four in-pipeline agents: **Scout → Planner → Worker → Gatekeeper**. The Planner's job was to (a) decompose the Scout's task into ordered steps, (b) scope it down to the smallest shippable slice if too large, (c) define a binary success criterion, and (d) call out risks.

In practice, the Planner's outputs overlap heavily with the Scout's:

| Scout produces | Planner produces |
|---|---|
| `where: string[]` | `filesToModify: string[]` |
| `successCriteria: string` | `successCriteria: string` (restated) |
| `what` + `why` | `steps[]` + `riskAssessment` |

More importantly, **scope discipline lived in two places** — the Scout's "single most impactful task" and the Planner's "smallest shippable slice" — which meant ownership was split and ambiguous. The principle "smallest actionable unit per cycle" is load-bearing for the whole loop; it deserves a single owner.

## Decision

Remove the Planner role. The pipeline is now **Scout → Worker → Gatekeeper**.

- **Scout** owns scope discipline: must propose tasks small enough for one Worker session. Adds a `scopeJustification` field — one sentence explaining why this fits a single cycle.
- **Worker** consumes ScoutOutput directly. The Worker's system prompt gains a brief pre-write reasoning preamble: list the files you'll touch, search for callers of any symbol you'll rename or change, then write. This is internal reasoning by the same agent — not a separate role.
- **Gatekeeper** evaluates against Scout's `successCriteria`. The criterion-check step (binary/testable validation) is unchanged.

The "no agent that writes code evaluates its own output" principle is preserved — that principle is about the Gatekeeper, not the Planner.

## Alternatives considered

- **Make the Planner conditional** (Scout sets `complexity: trivial | standard`; trivial cycles skip Planner). Rejected: relocates the same scope-ownership ambiguity into a routing decision Scout has to make anyway. If Scout is competent enough to classify complexity, it's competent enough to scope correctly.
- **Keep the Planner only for risk assessment.** Rejected: a one-field role is ceremony. Risk thinking belongs in the Worker's pre-write reasoning, where the agent has full context and can act on it.
- **Single-agent collapse** (one agent does Scout + Worker + Gatekeeper, à la `karpathy/autoresearch`). Rejected: collapses the adversarial-Gatekeeper guarantee. Worth a separate ADR if ever revisited.

## Consequences

**Easier:**
- One fewer agent invocation per cycle. Real latency/token savings depend on Planner's share of the old budget (it was 2/15 min = ~13% of agent wall-clock by default), but the qualitative win is one less context hand-off.
- Single point of accountability for scope discipline (Scout).
- Fewer context-translation boundaries, so less drift between role outputs.
- Simpler orchestrator pseudocode.

**Harder:**
- Scout prompt has to carry more weight. Failure mode: Scout under-scopes a task, Worker times out or exceeds token budget. Mitigation: Retrospector clusters on `crash:timeout` and `crash:token-budget` cycles to feed prompt edits back into Scout.
- Worker prompt is denser (must include the pre-write reasoning preamble). Acceptable cost.

**What would invalidate this:**
- If Worker quality drops measurably without a separate planning step on tasks of medium complexity, reintroduce Planner as a conditional phase. The log will show it: a rising rate of `discard` cycles where the diff is broadly correct but the approach was wrong.
