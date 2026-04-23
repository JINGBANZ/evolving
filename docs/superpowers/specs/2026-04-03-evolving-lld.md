# Evolving — Low-Level Design

**Date:** 2026-04-03
**Status:** Draft
**Author:** Forrest + Claude
**Parent:** [High-Level Design](./2026-04-03-evolving-hld.md)

---

## 1. Agent Output Schemas

Each agent must return output matching these schemas. Malformed output = `crash`.

```typescript
// Scout
interface ScoutOutput {
  what: string          // concise task title
  why: string           // why this is the highest-impact task right now
  where: string[]       // relevant file paths or areas
  successCriteria: string  // binary, testable. One sentence, ≤12 words. Pass/fail when read back.
  generalizable: boolean   // anti-overfitting: "if this exact issue disappeared, would the fix still be worthwhile?"
}

// Planner
interface PlannerOutput {
  steps: string[]       // ordered implementation steps
  filesToModify: string[]  // files the Worker will touch
  successCriteria: string  // binary, testable. One sentence, ≤12 words. The Gatekeeper evaluates against this verbatim.
  riskAssessment: string   // what could go wrong
}

// Worker
interface WorkerOutput {
  commitHash: string    // the git commit created
  notes: string         // short description of what was done
}

// Gatekeeper
interface GatekeeperOutput {
  status: "keep" | "discard"
  reason: string        // detailed justification
  simplification: boolean  // true if the change reduces complexity without regressing functionality
}
```

**Edge case — empty Worker diff:** If the Worker determines the plan is already satisfied or produces no meaningful changes, it must still create a commit with a message explaining why. The Gatekeeper will see an empty diff and can decide to discard.

### Scout Anti-Overfitting Check

The Scout must set `generalizable: true` before proposing a task. The self-check: "If this exact issue disappeared tomorrow, would the fix still be worthwhile?" Tasks that are hyper-specific to one edge case, or that micro-optimize without broader benefit, should be deprioritized in favor of changes that improve the codebase structurally. The orchestrator enforces this — if `generalizable` is `false`, the task is logged as `idle` and the cycle skips.

### Gatekeeper Simplicity Evaluation

The Gatekeeper sets `simplification: true` when a change reduces code complexity (fewer lines, removed duplication, clearer structure) without regressing test results. The evaluation rule: **equal functionality with simpler code is a keep, not a no-op.** The Gatekeeper should not discard a cycle solely because it "only" simplified — simplification is a first-class positive outcome.

### Success Criteria: Binary and Short

Both `ScoutOutput.successCriteria` and `PlannerOutput.successCriteria` must be binary, testable, one sentence, and ≤12 words. This is a **quality rule enforced by the Gatekeeper**, not a programmatic schema check — see HLD principle #5. The intent is clarity of purpose at the articulation layer: the Worker executes against a sharp target, and the Gatekeeper evaluates against the same string verbatim. Fuzzy criteria are the most common cause of ambiguous verdicts.

Enforcement is two-point:
1. The **Planner's system prompt** states the rule as a hard requirement, with good/bad examples (see §14).
2. The **Gatekeeper's system prompt** includes a criterion-check step *before* diff evaluation: if `successCriteria` is not binary and testable, discard with reason `non-binary success criterion` and stop. This produces a distinct signal in the log that the Retrospector can cluster on and use to suggest Planner-prompt edits.

Examples:
- ✅ "All auth routes return 401 for missing tokens."
- ✅ "Parser handles empty input without throwing."
- ❌ "Improve the parser." (not binary, not testable)
- ❌ "Refactor auth module for cleaner structure and better test coverage." (not binary, too long)

### Retrospector (off-pipeline)

The Retrospector runs outside the cycle loop, invoked only by `npx evolving retrospect`. It reads the log and the current prompt files, and returns structured suggestions. The orchestrator serializes the result as markdown under `.evolving/retrospectives/`.

```typescript
// Retrospector — off-pipeline, never runs during a cycle
interface RetrospectorOutput {
  windowSize: number                 // cycles analyzed
  patterns: Array<{
    description: string              // e.g., "5 of last 20 cycles discarded for test regressions under src/auth/"
    cycles: number[]                 // cycle numbers cited as evidence
  }>
  suggestions: Array<{
    promptFile: "scout" | "planner" | "worker" | "gatekeeper"
    diff: string                     // unified diff against the current prompt file
    rationale: string                // one line tying the edit to a pattern above
  }>
}
```

The Retrospector is forbidden from writing to `.evolving/prompts/`. The markdown artifact is a human-review surface, not an auto-applied change.

---

## 2. Agent Runtime Interface

```typescript
interface AgentRuntime {
  run(opts: {
    systemPrompt: string
    input: string
    tools: Tool[]
    timeoutMs: number
    workingDir: string
  }): Promise<AgentResult>
}

interface AgentResult {
  output: string
  tokensUsed: number
  durationMs: number
  status: "ok" | "timeout" | "error"
}
```

### v1 Backend: `claude-cli`

Shells out to the `claude` CLI with `--system-prompt`, `--allowedTools`, etc. Uses existing Claude subscription, zero API key setup.

**Future backends (v2+):** Direct API calls to Anthropic, OpenAI, etc. The interface is designed to support this, but only `claude-cli` is implemented for v1.

---

## 3. Tool Permissions Per Agent

```typescript
const toolsets = {
  scout:         [readFile, searchFiles, listFiles],
  planner:       [readFile, searchFiles, listFiles],
  worker:        [readFile, writeFile, searchFiles, listFiles, runCommand],
  gatekeeper:    [readFile, searchFiles, listFiles],
  retrospector:  [readFile],  // reads log + prompt files only; no writes, no command exec
}
```

Permission control is "which tools you pass in." Protected paths from config are enforced at the tool level — `writeFile` rejects writes to protected paths before the agent sees the result.

### `runCommand` Filtering (Worker only)

- `allowedCommands` uses **exact match** against the full command string. `npm run lint` is allowed; `npm run lint && rm -rf /` is not.
- Compound commands (containing `;`, `&&`, `||`, `|`, backticks, or `$()`) are **always rejected**, regardless of allowlist. This prevents injection via chaining.
- The Worker can only run commands that appear verbatim in `allowedCommands`.
- The test command from config is included in `allowedCommands` so the Worker can run tests during development as a feedback loop. The orchestrator's post-work test run is the authoritative result passed to the Gatekeeper.

Scout and Gatekeeper have no `runCommand` — they receive test results from the orchestrator as context.

---

## 4. Test Result Interface

```typescript
interface TestResult {
  passed: number
  failed: number
  skipped: number
  coverage: number          // percentage, 0-100
  raw: string               // full test output for agent context
  success: boolean          // all tests passed
}
```

---

## 5. Log Entry Schema

```typescript
// Common fields — present on every log entry
interface CycleEntryBase {
  cycle: number                // monotonically increasing
  timestamp: string            // ISO 8601
  status: "keep" | "discard" | "crash" | "idle"
  duration_s: number           // wall-clock time for entire cycle
  tokens: {                    // per-agent token usage (0 for agents that didn't run)
    scout: number
    planner: number
    worker: number
    gatekeeper: number
  }
  tests?: {                    // omitted only if cycle crashed before baseline ran
    baseline?: TestSnapshot    // always present unless crash happened during baseline itself
    postWork?: TestSnapshot    // present when the Worker phase completed
  }
}

interface TestSnapshot {
  passed: number
  failed: number
  coverage: number             // 0-100
}

// Status-specific fields
interface KeepEntry extends CycleEntryBase {
  status: "keep"
  commit: string               // git commit hash
  task: string                 // task title from Scout
  description: string          // what the Worker did
}

interface DiscardEntry extends CycleEntryBase {
  status: "discard"
  task: string
  reason: string               // why the Gatekeeper rejected
}

interface CrashEntry extends CycleEntryBase {
  status: "crash"
  task: string | null          // null if crash happened before Scout produced a task
  phase: "baseline" | "scout" | "planner" | "worker" | "test" | "gatekeeper"
  error: string
}

interface IdleEntry extends CycleEntryBase {
  status: "idle"
}

type CycleEntry = KeepEntry | DiscardEntry | CrashEntry | IdleEntry
```

---

## 6. Orchestrator Pseudocode

```typescript
async function runCycle(config: Config, history: CycleEntry[]): Promise<void> {
  const checkpoint = getCurrentCommitHash()
  let task: ScoutOutput | null = null
  let phase: string = "baseline"

  try {
    // Run baseline tests at cycle start — shared by Scout and Gatekeeper
    const baseline = await runTests(config.testing.command)

    // Check coverage — if below threshold, inject constraint into Scout prompt
    const coverageMet = baseline.coverage >= config.testing.coverageThreshold
    const scoutConstraint = coverageMet
      ? null
      : "Coverage is below threshold. You MUST pick a task that adds tests."

    phase = "scout"
    task = await runAgent("scout", {
      goal: config.goal,
      history: summarizeHistory(history),
      baseline,
      constraint: scoutConstraint,
    })

    if (task === null) {
      appendLog({ status: "idle", ... })
      return
    }

    phase = "planner"
    const plan = await runAgent("planner", { task })

    // Validate plan: are target files outside protected paths?
    validatePlanPaths(plan.filesToModify, config.boundaries.protectedPaths)

    phase = "worker"
    await runAgent("worker", { plan })

    // Orchestrator runs authoritative tests — Worker may have run tests too, but these are the official results
    phase = "test"
    const testResults = await runTests(config.testing.command)

    phase = "gatekeeper"
    const verdict = await runAgent("gatekeeper", {
      plan,
      diff: getDiff(checkpoint),
      testResults,
      baseline,
    })

    if (verdict.status === "keep") {
      appendLog({ status: "keep", commit: getCurrentCommitHash(), task: task.what, ... })
    } else {
      gitResetTo(checkpoint)
      appendLog({ status: "discard", task: task.what, reason: verdict.reason, ... })
    }
  } catch (error) {
    gitResetTo(checkpoint)
    appendLog({ status: "crash", task: task?.what ?? null, phase, error: error.message, ... })
  }
}
```

---

## 7. Time Budget Allocation (defaults)

| Phase         | Budget     | Rationale                                 |
|---------------|------------|-------------------------------------------|
| Baseline test | not capped | Depends on test suite — measured, not budgeted |
| Scout         | 2 min      | Reading + reasoning, no writing           |
| Planner       | 2 min      | Reading + planning, no writing            |
| Worker        | 8 min      | Bulk of the work — writing code           |
| Post-work test| not capped | Same test suite as baseline               |
| Gatekeeper    | 3 min      | Reading diff, evaluating test results     |

Agent phases share the 15-minute budget. Test execution is outside the budget — it's a fixed cost of the project's test suite, not the agent's work.

---

## 8. History Summarization Strategy

The cycle history (`evolving.log.jsonl`) can grow large over many cycles. The orchestrator summarizes it before passing to the Scout:

- **Last 20 entries:** passed in full (recent context matters most).
- **Older entries:** compressed to a summary — counts by status, list of kept task titles, list of tasks that were discarded twice (so Scout knows what to avoid).
- **If even the summary exceeds a token threshold** (configurable, default 4000 tokens): truncate oldest summaries first.

The Scout never reads the raw log file directly. The orchestrator always mediates.

---

## 9. Concurrency & Locking

Only one evolving process can run per repository at a time.

- On startup, the orchestrator creates `.evolving/lock` containing `{ pid, startedAt }`.
- On exit (clean or crash), the lock is removed. The orchestrator registers `SIGINT` and `SIGTERM` handlers that: (1) reset git to the current cycle's checkpoint if a Worker phase is in progress, (2) remove the lock file, (3) exit cleanly.
- If a lock exists at startup: check if the PID is still alive. If yes, refuse to start. If the process is dead (stale lock), remove it and proceed with a warning.

---

## 10. Configuration Schema

```json
{
  "version": 1,
  "goal": "Help this app attract more users by improving UX, performance, and reliability",
  "boundaries": {
    "protectedPaths": ["database/migrations/", "src/auth/", "src/api/contracts/"],
    "allowedFileExtensions": [".ts", ".tsx", ".js", ".jsx", ".json", ".css"],
    "allowDelete": false,
    "allowedCommands": ["npm run lint", "npm run build"]
  },
  "testing": {
    "command": "npm test -- --coverage",
    "coverageThreshold": 80
  },
  "runtime": {
    "backend": "claude-cli",
    "timeoutMinutes": 15,
    "timeBudget": {
      "scout": 2,
      "planner": 2,
      "worker": 8,
      "gatekeeper": 3
    }
  },
  "safety": {
    "maxCyclesWithoutProgress": 5,
    "maxTokensPerCycle": 100000,
    "maxTotalTokens": 1000000
  },
  "retrospect": {
    "windowSize": 20
  }
}
```

### Enforcement Model

| What                      | Enforced by          | How                                              |
|---------------------------|----------------------|--------------------------------------------------|
| Protected paths           | Orchestrator (tool)  | `writeFile` rejects writes to protected paths    |
| File extensions           | Orchestrator (tool)  | `writeFile` rejects writes to disallowed extensions |
| Timeout                   | Orchestrator         | Process-level kill after configured time          |
| Coverage threshold        | Orchestrator         | Checks coverage, injects hard constraint into Scout prompt |
| Test command              | Orchestrator         | Orchestrator runs authoritative tests; Worker may also run tests for self-correction |
| Allowed commands          | Orchestrator (tool)  | `runCommand` rejects commands not in whitelist    |
| File deletion             | Orchestrator (tool)  | `deleteFile` tool absent when `allowDelete: false` |
| Token budget              | Orchestrator         | Kills cycle if token ceiling exceeded             |
| No-progress limit         | Orchestrator         | Exits loop with warning if last N cycles produced no `keep` |
| Branch safety             | Orchestrator         | Verifies `evolving` branch before and after each phase |
| Goal                      | Agent prompt         | Injected into Scout's system prompt               |

### `allowDelete` Enforcement

When `false`, there is no `deleteFile` tool available. Since `runCommand` uses exact match against `allowedCommands`, deletion via shell commands (e.g., `rm`) is only possible if the user explicitly adds such a command to the allowlist.

---

## 11. Init Phase Details

### `evolving init`

1. Creates the `evolving` branch from current HEAD.
2. If an `evolving` branch already exists, prompts: resume from existing branch, or create a new branch with a suffix (e.g., `evolving-2`).
3. Generates `evolving.config.json` via interactive prompts (goal, boundaries, runtime backend).
4. Scaffolds `.evolving/prompts/` with default agent system prompts.
5. Adds `evolving.log.jsonl`, `.evolving/lock`, and `.evolving/retrospectives/` to `.gitignore`.
6. Commits this setup as the first commit on the evolving branch.

### File Layout

```
project/
├── evolving.config.json      # enforced by orchestrator: goal, boundaries, settings
├── evolving.log.jsonl        # append-only cycle history (gitignored)
└── .evolving/
    ├── lock                  # runtime lockfile (gitignored)
    ├── prompts/              # system prompts per agent role (human-editable)
    │   ├── scout.md
    │   ├── planner.md
    │   ├── worker.md
    │   ├── gatekeeper.md
    │   └── retrospector.md
    └── retrospectives/       # Retrospector output, timestamped markdown (gitignored)
        └── 2026-04-23T14-22-01Z.md
```

---

## 12. `evolving history` Output

Reads `evolving.log.jsonl` and prints a transparency table followed by a summary footer. This is the primary surface for answering "what did the agents do, at what cost, with what effect?"

**Row format (one per cycle):**

```
Cycle  Status   Duration  Tokens  Coverage  Task
-----  -------  --------  ------  --------  --------------------------------------------
  41   keep      6m 12s    48k    78 → 79   Add regression test for empty-input parser
  42   discard   4m 33s    32k    79 → 79   Refactor auth middleware for clarity
  43   crash     1m 02s     5k    —         (worker phase: writeFile rejected path)
  44   idle      0m 08s      3k   79        —
```

**Summary footer:**

```
20 cycles shown · keeps 9 · discards 7 · crashes 3 · idles 1
keep rate 45% · avg duration 5m 21s · cumulative tokens 612k
coverage trend 62 → 79 (+17)
```

**Rules:**

- Coverage column shows `before → after` for `keep`/`discard`; just `before` for `idle`; `—` if no baseline ran (crash before baseline).
- Tokens are summed across agents per cycle; the detailed breakdown is in the raw log.
- Task column is the Scout's `what` for keep/discard, `null` for idle, and a parenthesized error summary for crash.
- Default shows the last 50 cycles; `--all` shows everything; `--since <cycle>` filters from a cycle number.

---

## 13. `evolving retrospect` Flow

Invoked manually — never by the orchestrator, never inside a cycle.

```
1. Read the last N cycles from evolving.log.jsonl (N from config.retrospect.windowSize).
2. Read current contents of .evolving/prompts/*.md.
3. Invoke the Retrospector agent with:
   - log window (structured)
   - current prompts (verbatim)
   - instruction: identify patterns, propose targeted prompt edits
4. Validate RetrospectorOutput against schema. Malformed output = exit 1, no artifact written.
5. Render output as markdown to .evolving/retrospectives/<ISO-timestamp>.md:
   - Header: window size, cycle range, counts by status
   - "Observed Patterns" section
   - "Suggested Prompt Edits" section — one subsection per prompt file, unified diff + rationale
6. Print the artifact path to stdout.
```

The Retrospector's tool permission set excludes `writeFile`, so it cannot modify prompt files even if prompted to. The orchestrator (plain TypeScript) writes the artifact; the agent only produces structured output.

---

## 14. Default Agent Prompt Contents

`evolving init` scaffolds `.evolving/prompts/*.md` with defaults. Humans are free to edit these over time (directly, or with Retrospector assistance), but each default **must** contain specific clauses that encode the quality rules this spec relies on. These clauses are the contract between the orchestrator and the agents; removing one breaks an assumption elsewhere in the pipeline.

### `scout.md` must include

- A runtime slot for the project goal (injected by the orchestrator — not baked in).
- The anti-overfitting self-check: *"If this exact issue disappeared tomorrow, would the fix still be worthwhile?"* Must set `generalizable` accordingly.
- The binary-success-criteria rule with the examples from §1.
- The `ScoutOutput` schema contract.

### `planner.md` must include

- The smallest-shippable-slice directive: if the task cannot fit one cycle, scope it down.
- **The binary-success-criteria rule as a hard requirement**, with the examples from §1 and these rejected patterns called out explicitly: "improve X", "make Y more robust", "refactor Z for clarity".
- The `PlannerOutput` schema contract.

### `worker.md` must include

- Execute the plan in order; do not freelance beyond it.
- Tests run during the Worker phase are for self-correction only; the orchestrator's post-work run is authoritative.
- Must produce exactly one commit (an empty commit with an explanation is allowed when the plan turns out to be already satisfied).
- The `WorkerOutput` schema contract.

### `gatekeeper.md` must include

- **Two-stage evaluation, in this order:**
  1. **Criterion check.** Is `successCriteria` actually binary and testable — can you point to a specific test result, command output, or file state that makes it pass or fail? If not, discard with `reason: "non-binary success criterion: <brief explanation>"` and stop. Do not guess what the Planner meant.
  2. **Diff evaluation.** Assume the change is bad until proven otherwise. Check for regressions by comparing post-work test results to baseline. Treat equal functionality with less complexity as a `keep` (set `simplification: true`), not a no-op.
- Never sees the Worker's self-assessment — only the plan, the diff, baseline tests, and post-work tests.
- The `GatekeeperOutput` schema contract.

### `retrospector.md` must include

- Input: last N cycle log entries and the current contents of all four in-pipeline prompt files.
- Cluster patterns across discards, crashes, and idles. Pay special attention to recurring discard reasons — `non-binary success criterion` in particular is a direct signal the Planner prompt needs revision.
- Propose prompt edits as unified diffs against the current files, with rationale tied to specific cycles.
- Must never write files — return `RetrospectorOutput`; the orchestrator renders the artifact.

### On evolving the defaults

Humans may freely edit any prompt. The Retrospector, however, should flag any suggested edit that would remove or weaken one of the required clauses above — those clauses exist so the orchestrator's assumptions hold. The human is still free to accept such an edit; the flag just ensures the choice is conscious.
