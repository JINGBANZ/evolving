# Evolving — Design Specification

**Date:** 2026-04-03
**Status:** Draft
**Author:** Forrest + Claude

---

## 1. System Overview

Evolving is a CLI tool that runs an autonomous evolution loop on any software project. The user provides a broad goal (e.g., "improve code quality", "add features that help the app succeed", "help attract more users"), and evolving runs continuous cycles that discover, plan, execute, and gate changes — one small, safe change per cycle.

### Core Loop

```
┌─────────────────────────────────────────────────┐
│                   One Cycle                      │
│                                                  │
│   Scout → Planner → Worker → Gatekeeper          │
│                                                  │
│   Input: goal + history     Output: keep/discard │
└─────────────────────────────────────────────────┘
        │                              │
        └──── next cycle reads ────────┘
```

### Invariants

- Every cycle flows forward. No backtracking within a cycle.
- Every cycle produces exactly one log entry with status: `keep`, `discard`, `crash`, or `idle`.
- A kept cycle = one git commit on the `evolving` branch. A discarded cycle = `git reset`, no trace in git history.
- Each task gets max 2 cycle attempts. Identification is approximate — the Scout is prompted to check history and avoid retrying tasks that match prior discards by intent, not by exact string match. This is a prompt-level guideline, not a programmatic guarantee.
- Each cycle has a 15-minute wall-clock budget (excluding test execution time — see Section 3).
- No agent that writes code evaluates its own output.
- All work happens on the `evolving` branch, never on main.

### CLI Interface

```bash
npx evolving init              # creates config, scaffolds prompts, checks out evolving branch
npx evolving run               # runs indefinitely
npx evolving run --once        # runs one cycle
npx evolving history           # shows the log
npx evolving merge             # interactive merge of evolving branch into main
```

---

## 2. Agent Roles

### Scout

- **Purpose:** Creatively assess the codebase through the lens of the goal. Think like a senior developer who deeply cares about the project's success and has full autonomy to decide what matters most. Operates with the understanding that no human is reviewing in real-time.
- **Input:** Goal from config, cycle history summary (see Section 3: History Strategy), baseline test results (run by orchestrator at cycle start), tool access to codebase.
- **Output:** `ScoutOutput` (see Section 2.1).
- **Rules:**
  - Thinks broadly: code quality, user experience, performance, security, missing features, architectural debt — whatever best serves the goal.
  - Reads past cycle history to avoid re-attempting tasks that were discarded twice.
  - Scopes tasks to fit within the 15-minute cycle budget.
  - Creative and autonomous — not just scanning for lint warnings.
- **Permissions:** Read-only. No `runCommand` — the orchestrator runs tests at cycle start and passes results to Scout as context.

### Planner

- **Purpose:** Turn the Scout's task into a concrete, step-by-step implementation plan.
- **Input:** The task from Scout, tool access to relevant files.
- **Output:** `PlannerOutput` (see Section 2.1).
- **Rules:**
  - If the task is too large for one cycle, breaks it into a smaller slice and plans only that slice.
  - Defines what "done" looks like — the Worker and Gatekeeper both reference this.
- **Permissions:** Read-only.

### Worker

- **Purpose:** Execute the plan. Write code.
- **Input:** The plan from Planner, full tool access.
- **Output:** `WorkerOutput` (see Section 2.1). The Worker creates a git commit on the evolving branch.
- **Rules:**
  - Follows the plan. Does not freelance beyond it.
  - Does NOT run tests — the orchestrator handles test execution after the Worker phase. This avoids double test runs and ensures tests are run in a controlled, consistent way.
  - If the Worker determines the plan is already satisfied or produces no meaningful changes, it must still create a commit with a message explaining why no changes were needed. The Gatekeeper will see an empty diff and can decide to discard.
  - Time-aware — if running long, finishes what it can cleanly rather than rushing.
- **Permissions:** Read + write + run commands. Write access filtered by protected paths. `runCommand` is limited to non-test commands (e.g., linting, type checking).

### Gatekeeper

- **Purpose:** Critically evaluate the Worker's changes. Decide keep or discard.
- **Input:** The plan from Planner + git diff from Worker + test results and coverage (run by orchestrator) + baseline test results from cycle start.
- **Output:** `GatekeeperOutput` (see Section 2.1).
- **Rules:**
  - Strict and adversarial — assumes the change is bad until proven otherwise.
  - Checks that the change actually addresses the task's success criteria.
  - Checks for regressions by comparing test results against the baseline from cycle start.
  - Never sees the Worker's self-assessment — only the diff and test results.
- **Permissions:** Read-only. No `runCommand` — test results are provided by the orchestrator.

### 2.1 Structured Output Schemas

Each agent must return output matching these schemas. Malformed output = `crash`.

```typescript
// Scout
interface ScoutOutput {
  what: string          // concise task title
  why: string           // why this is the highest-impact task right now
  where: string[]       // relevant file paths or areas
  successCriteria: string  // how to know the task is done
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
}
```

---

## 3. Orchestrator & State Management

### Orchestrator

The orchestrator is plain TypeScript code (not an agent) that runs the pipeline and manages state.

```typescript
// Test results — returned by the orchestrator's test runner
interface TestResult {
  passed: number
  failed: number
  skipped: number
  coverage: number          // percentage, 0-100
  raw: string               // full test output for agent context
  success: boolean          // all tests passed
}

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

    // Orchestrator runs tests — single source of truth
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

Key details:
- Tests run exactly twice per cycle: once at start (baseline) and once after Worker. Both by the orchestrator. Agents never run tests themselves.
- The checkpoint is created before any agent runs. Any failure at any phase resets to checkpoint.
- Coverage gating is orchestrator-enforced: if below threshold, the Scout receives a hard constraint to focus on tests.

### Time Budget Allocation (defaults)

| Phase         | Budget  | Rationale                                 |
|---------------|---------|-------------------------------------------|
| Baseline test | not capped | Depends on test suite — measured, not budgeted |
| Scout         | 2 min   | Reading + reasoning, no writing           |
| Planner       | 2 min   | Reading + planning, no writing            |
| Worker        | 8 min   | Bulk of the work — writing code           |
| Post-work test| not capped | Same test suite as baseline               |
| Gatekeeper    | 3 min   | Reading diff, evaluating test results     |

Agent phases share the 15-minute budget. Test execution is outside the budget — it's a fixed cost of the project's test suite, not the agent's work. If the test suite is slow, that's a project problem, not an evolving problem.

Configurable in `evolving.config.json`.

### History Strategy

The cycle history (`evolving.log.jsonl`) can grow large over many cycles. The orchestrator summarizes it before passing to the Scout:

- **Last 20 entries:** passed in full (recent context matters most).
- **Older entries:** compressed to a summary — counts by status, list of kept task titles, list of tasks that were discarded twice (so Scout knows what to avoid).
- **If even the summary exceeds a token threshold** (configurable, default 4000 tokens): truncate oldest summaries first.

The Scout never reads the raw log file directly. The orchestrator always mediates.

### Concurrency & Locking

Only one evolving process can run per repository at a time.

- On startup, the orchestrator creates `.evolving/lock` containing `{ pid, startedAt }`.
- On exit (clean or crash), the lock is removed. The orchestrator registers `SIGINT` and `SIGTERM` handlers that: (1) reset git to the current cycle's checkpoint if a Worker phase is in progress, (2) remove the lock file, (3) exit cleanly.
- If a lock exists at startup: check if the PID is still alive. If yes, refuse to start. If the process is dead (stale lock), remove it and proceed with a warning.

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

`evolving.log.jsonl` and `.evolving/lock` are gitignored — they are runtime state, not project state. The log persists across runs but is not committed.

### What Is Persisted

- **`evolving.config.json`** — the human's interface to the system. Goal is natural language; everything else is programmatic configuration enforced by the orchestrator. Committed to git.
- **`evolving.log.jsonl`** — one JSON line per cycle. Append-only, never modified. Gitignored.
- **`.evolving/prompts/`** — system prompts per agent. Human-editable. These are the "DNA" of evolving — the human evolves these, the agents evolve the project. Committed to git.

### What Is NOT Persisted

- Codebase analysis — derivable by reading the code.
- Agent conversation history — each cycle starts fresh.
- Task backlogs — Scout picks fresh each cycle.
- Any derived state (rule: if it's derivable, don't persist it).

### Log Entry Schema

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

## 4. Agent Runtime — Pluggable Backend

### Interface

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

### Built-in Backend (v1)

| Backend      | How it works                                                                 | When to use                                      |
|--------------|-----------------------------------------------------------------------------|--------------------------------------------------|
| `claude-cli` | Shells out to `claude` CLI with `--system-prompt`, `--allowedTools`, etc.   | Uses existing Claude subscription, zero API key setup |

**Future backends (v2+):** Direct API calls to Anthropic, OpenAI, etc. The `AgentRuntime` interface is designed to support this, but only `claude-cli` is implemented for v1. Building two backends before proving the concept is unnecessary scope.

### Configuration

```json
{
  "runtime": {
    "backend": "claude-cli",
    "timeoutMinutes": 15,
    "timeBudget": {
      "scout": 2,
      "planner": 2,
      "worker": 8,
      "gatekeeper": 3
    }
  }
}
```

### Tool Permissions Per Agent

```typescript
const toolsets = {
  scout:      [readFile, searchFiles, listFiles],
  planner:    [readFile, searchFiles, listFiles],
  worker:     [readFile, writeFile, searchFiles, listFiles, runCommand],
  gatekeeper: [readFile, searchFiles, listFiles],
}
```

Permission control is "which tools you pass in." Protected paths from config are enforced at the tool level — `writeFile` rejects writes to protected paths before the agent sees the result.

**`runCommand` filtering (Worker only):**
- `allowedCommands` uses **exact match** against the full command string. `npm run lint` is allowed; `npm run lint && rm -rf /` is not.
- Compound commands (containing `;`, `&&`, `||`, `|`, backticks, or `$()`) are **always rejected**, regardless of allowlist. This prevents injection via chaining.
- The Worker can only run commands that appear verbatim in `allowedCommands`.

Scout and Gatekeeper have no `runCommand` — the orchestrator runs tests and passes results as context. This is simpler and cheaper than giving agents the ability to run arbitrary commands.

---

## 5. Init Phase & Configuration

### `evolving init`

1. Creates the `evolving` branch from current HEAD.
2. If an `evolving` branch already exists, prompts: resume from existing branch, or create a new branch with a suffix (e.g., `evolving-2`).
3. Generates `evolving.config.json` via interactive prompts (goal, boundaries, runtime backend).
4. Scaffolds `.evolving/prompts/` with default agent system prompts.
5. Adds `evolving.log.jsonl` and `.evolving/lock` to `.gitignore`.
6. Commits this setup as the first commit on the evolving branch.

### `evolving.config.json` — Full Schema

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

**Changes from earlier draft:**
- `allowedLanguages` replaced with `allowedFileExtensions` — enforceable. The `writeFile` tool rejects writes to files with extensions not in this list.
- `noNewDependencies` and `allowInstall` removed — redundant with `allowedCommands`. If `npm install` is not in `allowedCommands`, the Worker can't run it.
- `allowDelete` enforced by the tool layer: when `false`, there is no `deleteFile` tool available. Since `runCommand` uses exact match against `allowedCommands`, deletion via shell commands (e.g., `rm`) is only possible if the user explicitly adds such a command to the allowlist.

### Enforcement Model

| What                      | Enforced by          | How                                              |
|---------------------------|----------------------|--------------------------------------------------|
| Protected paths           | Orchestrator (tool)  | `writeFile` rejects writes to protected paths    |
| File extensions           | Orchestrator (tool)  | `writeFile` rejects writes to disallowed extensions |
| Timeout                   | Orchestrator         | Process-level kill after configured time          |
| Coverage threshold        | Orchestrator         | Checks coverage, injects hard constraint into Scout prompt |
| Test command              | Orchestrator         | Orchestrator runs tests, agents never do          |
| Allowed commands          | Orchestrator (tool)  | `runCommand` rejects commands not in whitelist    |
| File deletion             | Orchestrator (tool)  | `deleteFile` tool absent when `allowDelete: false` |
| Token budget              | Orchestrator         | Kills cycle if token ceiling exceeded             |
| No-progress limit         | Orchestrator         | Pauses loop if last N cycles produced no `keep`   |
| Branch safety             | Orchestrator         | Verifies `evolving` branch before and after each phase |
| Goal                      | Agent prompt         | Injected into Scout's system prompt               |

The config is parsed and type-checked at startup. Invalid config = evolving refuses to start.

---

## 6. Cycle Lifecycle (End to End)

```
1. STARTUP
   ├── Acquire lock (.evolving/lock) — abort if another instance is running
   ├── Parse evolving.config.json (validate, type-check)
   ├── Verify on evolving branch, clean git state
   ├── Load cycle history from evolving.log.jsonl
   └── Enter loop

2. BASELINE TEST (orchestrator)
   ├── Run test command from config
   ├── Collect test results and coverage
   ├── Check coverage against threshold
   └── If below threshold → set constraint flag for Scout

3. SCOUT PHASE (2 min budget)
   ├── Orchestrator builds prompt: goal + history summary + baseline results + constraint
   ├── Orchestrator passes read-only tools (no runCommand)
   ├── Scout explores codebase, returns one task
   ├── If Scout returns null → log "idle", pause 60s, restart loop
   │   └── After 3 consecutive idle cycles → exit loop
   └── Orchestrator validates task structure against ScoutOutput schema

4. PLANNER PHASE (2 min budget)
   ├── Orchestrator passes: task from Scout + read-only tools
   ├── Planner returns: steps, files to modify, success criteria
   ├── Orchestrator validates: are target files outside protected paths?
   │   └── If violation → reject plan, log discard, restart loop
   ├── Orchestrator validates: do target files have allowed extensions?
   └── Orchestrator validates plan structure against PlannerOutput schema

5. CHECKPOINT (orchestrator)
   └── Tag current HEAD — rollback point for any failure from here on

6. WORKER PHASE (8 min budget)
   ├── Orchestrator passes: plan + full tools (writes filtered by boundaries)
   ├── Worker writes code, commits to evolving branch
   └── If timeout → kill process, reset to checkpoint, log crash

7. POST-WORK TEST (orchestrator)
   ├── Run test command from config (same as baseline)
   ├── Collect test results and coverage
   └── Pass baseline + post-work results to Gatekeeper

8. GATEKEEPER PHASE (3 min budget)
   ├── Orchestrator passes: plan + git diff + baseline results + post-work results
   ├── Gatekeeper evaluates against success criteria
   ├── Gatekeeper checks for regressions (comparing against baseline)
   └── Returns verdict: keep or discard + reason

9. RESOLUTION
   ├── If keep → commit stays, append log entry
   ├── If discard → git reset to checkpoint, append log entry
   ├── If crash (any phase) → git reset to checkpoint, append log entry
   └── Return to step 2
```

### Guardrail Bootstrapping

Evolving can be added to any project, even one with zero tests. The first cycles naturally establish a test foundation:

1. Orchestrator runs baseline tests. If there is no test framework, the baseline returns zero coverage.
2. Coverage is below threshold → orchestrator injects hard constraint: "You MUST pick a task that adds tests."
3. Scout is forced to focus on test infrastructure until coverage threshold is met.
4. Only when the orchestrator confirms coverage is above threshold does the constraint lift.

This is orchestrator-enforced, not a suggestion. The Scout cannot choose to skip tests and go straight to business logic.

### Branch Lifecycle

- **All agent work happens on the `evolving` branch.** Never on main.
- **Merging back to main** is the human's decision. `npx evolving merge` provides an interactive flow: shows the diff against main, asks for confirmation, performs the merge.
- **If main advances:** the `evolving` branch will diverge. The orchestrator does NOT auto-rebase. The human can manually rebase or merge main into evolving. A future version could detect divergence and pause with a warning.
- **Re-init:** If `evolving init` is run when an `evolving` branch exists, it prompts: resume from existing, or create `evolving-2`.
- **Multiple streams:** Supported via branch naming (`evolving-perf`, `evolving-tests`). Each stream needs its own config file. This is a v2 concern.

---

## 7. Error Handling & Safety

### Crash Recovery

Every phase is wrapped by the orchestrator in a try/catch. No matter what fails — agent timeout, malformed output, runtime error, API failure — the response is:

1. Reset git to checkpoint.
2. Log cycle as `crash` with error message.
3. Move on to the next cycle.

The system never halts on a single failure.

### Git Safety

- Worker can only commit to the `evolving` branch. Orchestrator verifies branch before and after Worker phase.
- If git state is dirty at cycle start, the orchestrator refuses to proceed.
- The orchestrator never force-pushes, never rebases automatically, never touches main.
- The Worker's commit is speculative: on `keep`, it stands as-is; on `discard`, the orchestrator resets HEAD to the checkpoint, dropping the commit entirely.

### Runaway Protection

- **No-progress limit:** If the last N cycles (configurable, default 5) produced no `keep`, the orchestrator pauses and logs a warning. This catches all unproductive patterns — consecutive crashes, consecutive discards, interleaved crash/idle/discard, etc. The check is simple: count `keep` entries in the last N log entries. If zero, pause.
- **Token ceiling per cycle:** Tracked per cycle. If exceeded, the cycle is killed like a timeout.
- **Total token budget:** Cumulative across the entire run. Orchestrator stops when budget is exhausted.
- **Idle exit:** After 3 consecutive `idle` cycles, the loop exits. The Scout genuinely found nothing to do.

### Hard Boundaries (enforced, not suggested)

- Cannot write to protected paths (tool-level rejection).
- Cannot write files with disallowed extensions (tool-level rejection).
- Cannot run commands outside the allowed list (tool-level rejection).
- Cannot delete files unless `allowDelete: true` in config (tool absent when false).
- Cannot touch git history (no amend, no rebase, no force push).
- Cannot operate on any branch other than `evolving`.

### Structured Output Validation

Each agent must return output matching the TypeScript interfaces defined in Section 2.1. If an agent returns malformed output (can't parse the task, plan, or verdict), the orchestrator treats it as `crash` — not a silent pass-through.

---

## Appendix: Design Principles

These principles guided the design and should guide implementation decisions:

1. **Forward-only pipeline.** The loop itself is the feedback mechanism. No escape hatches, no backtracking within a cycle.
2. **Measurable, discardable, repeatable.** Every cycle is an atomic unit with a clear outcome.
3. **If it's derivable, don't persist it.** Minimal state on disk.
4. **The human evolves the prompts. The agent evolves the project.** Clean separation of concerns.
5. **Enforce, don't suggest.** Safety boundaries are programmatic, not prompt-based. Where enforcement is impractical (e.g., task deduplication), the spec explicitly notes it as prompt-level.
6. **Scoped context, not accumulated context.** Each agent gets only what it needs for its phase. The Scout sees cross-cycle history, but it is summarized and truncated by the orchestrator, not raw.
7. **The system writes no code until it can verify that code.** The orchestrator enforces this by constraining the Scout to test tasks until coverage threshold is met. During bootstrap cycles, the Worker writes test infrastructure — which is itself verifiable by running the tests.
8. **Fully autonomous.** No human handoff. If a task fails, move on.
9. **Creative, not mechanical.** Scout thinks like a senior developer with ownership, not a linter.
10. **Simple over clever.** The orchestrator is a straightforward state machine. The intelligence lives in the agents and their prompts.
