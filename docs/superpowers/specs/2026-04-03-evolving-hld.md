# Evolving — High-Level Design

**Date:** 2026-04-03
**Status:** Draft
**Author:** Forrest + Claude

---

## 1. Vision

Everything is moving and progressing. Software iterates every second, drug research progresses every day, vehicle design evolves every year. Evolving harnesses AI agents to continuously iterate and improve a piece of software — autonomously, safely, and measurably.

Evolving is a plug-and-play CLI tool that can be added to any software project. The user provides a broad goal (e.g., "improve code quality", "add features that help the app succeed", "help attract more users"), and evolving runs continuous cycles that discover, plan, execute, and gate changes — one small, safe change per cycle.

---

## 2. Core Loop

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

The pipeline is **forward-only**. No backtracking within a cycle. If something goes wrong, the cycle completes (or crashes), logs the outcome, and the next cycle incorporates that history. The loop itself is the feedback mechanism.

Every cycle produces exactly one outcome: `keep`, `discard`, `crash`, or `idle`. A kept cycle is one git commit. A discarded or crashed cycle leaves no trace in git.

---

## 3. Agent Roles

Four agents, each with a distinct responsibility and strict permission boundaries. No agent that writes code ever evaluates its own output.

### Scout

The creative brain. Assesses the codebase through the lens of the goal and picks the single most impactful task for this cycle. Thinks like a senior developer with full ownership — considers code quality, user experience, performance, security, missing features, architectural debt. Operates with the understanding that no human is watching.

**Permissions:** Read-only. Receives baseline test results from the orchestrator as context.

### Planner

Turns the Scout's task into a concrete implementation plan. If the task is too large for one cycle, scopes it down to the smallest shippable slice. Defines what "done" looks like — both the Worker and Gatekeeper reference this.

**Permissions:** Read-only.

### Worker

Executes the plan. Writes code, creates a git commit. Follows the plan — does not freelance beyond it. Does NOT run tests (the orchestrator owns test execution).

**Permissions:** Read + write + limited command execution. Write access filtered by protected paths.

### Gatekeeper

The adversary. Critically evaluates the Worker's changes. Assumes the change is bad until proven otherwise. Checks for regressions by comparing post-work test results against the baseline. Never sees the Worker's self-assessment — only the diff and test results.

**Permissions:** Read-only. Receives test results from the orchestrator.

---

## 4. Orchestrator

The orchestrator is plain TypeScript code (not an agent). It owns the pipeline, manages state, and enforces all safety boundaries.

**Key responsibilities:**

- **Runs the pipeline:** Scout → Planner → Worker → Gatekeeper, sequentially.
- **Runs tests:** Tests execute exactly twice per cycle — once at start (baseline) and once after the Worker. Agents never run tests themselves. This ensures consistency and prevents hallucinated test results.
- **Enforces boundaries:** Protected paths, file extensions, allowed commands, timeouts, token budgets — all enforced programmatically at the tool level, not by prompting agents to behave.
- **Enforces coverage gating:** If coverage is below the configured threshold, the orchestrator injects a hard constraint forcing the Scout to pick test tasks. This is how the guardrail bootstraps itself.
- **Manages git safety:** Creates a checkpoint before the Worker phase. On discard or crash, resets to checkpoint. Only operates on the `evolving` branch. Never force-pushes, rebases, or touches main.
- **Manages history:** Summarizes cycle history (last 20 entries in full, older entries compressed) before passing to the Scout. Prevents context bloat.
- **Validates structured output:** Each agent must return output matching an expected schema. Malformed output = crash.

---

## 5. Cycle Lifecycle

```
1. STARTUP
   ├── Acquire lock — abort if another instance is running
   ├── Parse and validate config
   ├── Verify on evolving branch, clean git state
   └── Enter loop

2. BASELINE TEST (orchestrator)
   ├── Run tests, collect coverage
   └── If coverage below threshold → constrain Scout to test tasks

3. SCOUT PHASE
   ├── Explore codebase, pick one task
   └── If nothing to do → log idle, pause, retry (exit after 3 idle cycles)

4. PLANNER PHASE
   ├── Turn task into implementation plan
   └── Orchestrator validates plan against boundaries

5. CHECKPOINT — tag current HEAD as rollback point

6. WORKER PHASE
   └── Execute plan, commit to evolving branch

7. POST-WORK TEST (orchestrator)
   └── Run tests again, collect results

8. GATEKEEPER PHASE
   └── Evaluate: keep or discard

9. RESOLUTION
   ├── Keep → commit stays, log entry
   ├── Discard → git reset to checkpoint, log entry
   └── Crash → git reset to checkpoint, log entry
```

---

## 6. Guardrail Bootstrapping

Evolving can be added to **any project, even one with zero tests**. The first cycles naturally establish a test foundation:

1. Orchestrator runs baseline tests → zero coverage.
2. Coverage below threshold → orchestrator injects hard constraint: Scout must pick test tasks.
3. First few cycles establish the test framework and add coverage.
4. Only when coverage meets the threshold does the constraint lift and business logic changes begin.

This is orchestrator-enforced, not a suggestion. The guardrail is organic — not a prerequisite, but the first phase of evolution.

---

## 7. State & Persistence

**What lives on disk:**

| File | Purpose | Git tracked? |
|------|---------|-------------|
| `evolving.config.json` | Goal, boundaries, safety settings — enforced by orchestrator | Yes |
| `.evolving/prompts/*.md` | System prompts per agent — human-editable "DNA" | Yes |
| `evolving.log.jsonl` | Append-only cycle history | No (gitignored) |
| `.evolving/lock` | Runtime lockfile | No (gitignored) |

**What is NOT persisted:** Codebase analysis, agent conversation history, task backlogs, any derived state. If it's derivable, don't persist it.

**The human evolves the prompts. The agents evolve the project.** Clean separation of concerns.

---

## 8. Safety Model

### Enforcement, Not Suggestion

All safety boundaries are programmatic. The orchestrator enforces them at the tool level — agents cannot bypass them even if they try.

- **Protected paths** — tool-level write rejection
- **File extension whitelist** — tool-level write rejection
- **Command whitelist** — exact match only, compound commands always rejected
- **Timeout** — process-level kill
- **Token budget** — cycle killed if exceeded
- **Branch safety** — only operates on `evolving` branch, never touches main
- **No-progress limit** — if last N cycles produced no `keep`, the loop pauses

### Crash Recovery

Any failure at any phase → reset git to checkpoint, log crash, move on. The system never halts on a single failure. Fully autonomous — no human handoff. If a task fails twice, the Scout moves on to something else.

### Git Safety

- Worker's commit is speculative: kept on success, dropped on failure.
- Orchestrator never force-pushes, rebases, or amends.
- Dirty git state at cycle start = refuse to proceed.

---

## 9. Branch Lifecycle

- All agent work happens on the `evolving` branch, created during `evolving init`.
- Merging back to main is the human's decision (`npx evolving merge`).
- If main advances, the orchestrator does NOT auto-rebase. The human reconciles manually.
- Multiple evolution streams are supported via branch naming (v2 concern).

---

## 10. CLI Interface

```bash
npx evolving init              # creates config, scaffolds prompts, checks out evolving branch
npx evolving run               # runs indefinitely
npx evolving run --once        # runs one cycle
npx evolving history           # shows the log
npx evolving merge             # interactive merge of evolving branch into main
```

---

## 11. Agent Runtime

The agent runtime is a pluggable interface. For v1, the only backend is `claude-cli` (shells out to the Claude CLI, uses existing subscription). The interface is designed to support future backends (direct API calls to Anthropic, OpenAI, etc.) without changing the orchestrator.

---

## 12. Design Principles

1. **Forward-only pipeline.** The loop itself is the feedback mechanism.
2. **Measurable, discardable, repeatable.** Every cycle is an atomic unit with a clear outcome.
3. **If it's derivable, don't persist it.** Minimal state on disk.
4. **The human evolves the prompts. The agent evolves the project.**
5. **Enforce, don't suggest.** Safety boundaries are programmatic, not prompt-based.
6. **Scoped context, not accumulated context.** Each agent gets only what it needs.
7. **The system writes no code until it can verify that code.** Tests first, always.
8. **Fully autonomous.** No human handoff. If a task fails, move on.
9. **Creative, not mechanical.** Scout thinks like a senior developer with ownership.
10. **Simple over clever.** The orchestrator is a straightforward state machine. The intelligence lives in the agents and their prompts.
