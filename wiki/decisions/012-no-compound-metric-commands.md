# 012. Metric commands cannot be shell pipelines; user-config `loc` is not a thing

**Status:** accepted

> See [specification.md §10](../specification.md#scalar-metrics) for the user-facing rule (no compound operators in `metrics[*].command`) and the built-in/user-config split this ADR codifies.

## Context

Spec §10's first canonical config example used `"loc": { "command": "tokei --output json src | jq .Total.code" }` — a shell pipeline. The same §10 also lists `loc` as a **built-in** that the orchestrator computes via `tokei`/`cloc` directly. Two contradictions:

1. The user-config `loc` example contains `|`, which `validateCommand` (the same gate `runCommand` uses) rejects as a compound operator. Layer-1 framework-disallowed per spec §10's enforcement model — never overridable by config.
2. Even ignoring the compound rejection: user-configuring `loc` clashes with `loc` being a built-in. Two `loc`s — one user-driven, one orchestrator-computed — would race or one would silently shadow the other.

The implementation in `src/orchestrator/metrics-runner.ts` consistently rejects compound commands and produces `null`. The spec's example was wrong; the code is right.

## Decision

User-config metric commands (`metrics[*].command`) are subject to the same compound-rejection gate as `runCommand`. **No `;`, `&&`, `||`, `|`, backticks, or `$()`** — even inside user config. Pipelines that need shell composition (e.g., `tokei … | jq …`) must be wrapped in a script the user maintains:

```js
// scripts/loc.mjs
import { execSync } from "node:child_process";
const out = JSON.parse(execSync("tokei --output json src", { encoding: "utf8" }));
console.log(out.Total.code);
```

```json
"metrics": { "loc-from-tokei": { "command": "node scripts/loc.mjs" } }
```

**Built-in metrics** (`loc`, `coverage`) are computed by the orchestrator without going through `MetricEntry` — they bypass `validateCommand` because no user command is involved. They live as a separate orchestrator-side computation, not as entries the user configures.

## Alternatives considered

- **`shell: true` for metric commands.** Rejected: undermines the layer-1 invariant that says compound operators are unconditionally rejected. The whole point of the gate is that no config layer can opt out; granting metrics an opt-in means an attacker who edits `evolving.config.json` (a tracked file) can run arbitrary shell.
- **`MetricEntry` accepts an explicit `args: string[]` array.** Rejected as scope creep for v1: it gets us a way to express `["tokei", "--output", "json", "src"]` cleanly, but doesn't solve the pipeline case anyway — pipelines need a shell. The wrapper-script convention solves both at the cost of one file the user owns; explicit `args` solves only the simple case.
- **Allow user-config `loc` to override the built-in.** Rejected: two `loc` entries means the orchestrator has to decide who wins, and either choice surprises the other audience. Built-in for `loc` and `coverage` keeps the user-facing `metrics[*]` for genuinely-custom metrics.

## Consequences

**Easier:**
- Layer-1 compound rejection holds uniformly. No metric-specific carve-out.
- `metrics-runner.ts:60` (`validateCommand(entry.command, [entry.command])`) is the same gate `runCommand` uses; one mental model, one set of tests.
- The user-facing `metrics[*]` section is for novel project-specific scalars only. Built-ins (`loc`, `coverage`) are orchestrator-internal.

**Harder:**
- Users wanting a quick `tokei | jq` one-liner must write a wrapper script. Friction is one file; the spec's example now points at that pattern.
- The orchestrator must implement built-in metrics (LOC via tokei/cloc; coverage already lives elsewhere in the log entry). Tracked under `wiki/status.md` "Not yet built".

**What would invalidate this:**
- A real demand for compound metric commands surfaces from real use. So far there's none — every metric the spec mentions resolves to a single command or a wrapper script.
- The wrapper-script ergonomics turn out to be a recurring pain point (e.g., users routinely getting it wrong, or wrapping every metric). Until that signal arrives, the wrapper convention is the right cost.
