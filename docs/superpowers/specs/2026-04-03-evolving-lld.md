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
  successCriteria: string  // how to know the task is done
  generalizable: boolean   // anti-overfitting: "if this exact issue disappeared, would the fix still be worthwhile?"
}

// Planner
interface PlannerOutput {
  steps: string[]       // ordered implementation steps
  filesToModify: string[]  // files the Worker will touch
  successCriteria: string  // measurable definition of done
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
  scout:      [readFile, searchFiles, listFiles],
  planner:    [readFile, searchFiles, listFiles],
  worker:     [readFile, writeFile, searchFiles, listFiles, runCommand],
  gatekeeper: [readFile, searchFiles, listFiles],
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
5. Adds `evolving.log.jsonl` and `.evolving/lock` to `.gitignore`.
6. Commits this setup as the first commit on the evolving branch.

### File Layout

```
project/
├── evolving.config.json      # enforced by orchestrator: goal, boundaries, settings
├── evolving.log.jsonl        # append-only cycle history (gitignored)
└── .evolving/
    ├── lock                  # runtime lockfile (gitignored)
    └── prompts/              # system prompts per agent role (human-editable)
        ├── scout.md
        ├── planner.md
        ├── worker.md
        └── gatekeeper.md
```
