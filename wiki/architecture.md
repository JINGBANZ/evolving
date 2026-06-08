# Architecture

> Living document. Edit in place as the design evolves — do not append dated copies. Pairs with [specification.md](./specification.md) for schemas and pseudocode.

---

## 1. Vision

Everything is moving and progressing. Software iterates every second, drug research progresses every day, vehicle design evolves every year. Evolving harnesses AI agents to continuously iterate and improve a piece of software — autonomously, safely, and measurably.

Evolving is a plug-and-play CLI tool that can be added to any software project. The user provides a broad goal (e.g., "improve code quality", "add features that help the app succeed", "help attract more users"), and evolving runs continuous cycles that discover, execute, and gate changes — one small, safe change per cycle.

---

## 2. Core Loop

```
┌─────────────────────────────────────────────────┐
│                   One Cycle                      │
│                                                  │
│        Scout → Worker → Gatekeeper               │
│                                                  │
│   Input: goal + history     Output: keep/discard │
└─────────────────────────────────────────────────┘
        │                              │
        └──── next cycle reads ────────┘
```

The pipeline is **forward-only**. No backtracking within a cycle. If something goes wrong, the cycle completes (or fails), logs the outcome, and the next cycle incorporates that history. The loop itself is the feedback mechanism.

Every cycle produces exactly one outcome: `keep`, `discard`, or `idle`. A kept cycle is one git commit. A discarded cycle leaves no trace in git — including a failure-origin discard, where a phase failed before any verdict (see [ADR 032](./decisions/032-merge-crash-into-discard.md)).

---

## 3. Agent Roles

Three in-pipeline agents, each with a distinct responsibility and strict permission boundaries. No agent that writes code ever evaluates its own output.

### Scout

The creative brain. Assesses the codebase through the lens of the goal and picks the single most impactful task for this cycle. Thinks like a solo technical founder — considers code quality, user experience, performance, security, missing features, architectural debt. Operates with the understanding that no human is watching.

Scout also owns **scope discipline**: the task must be small enough for a single Worker session. Scout defines what "done" looks like as a **binary, testable success criterion** — one sentence, ~12 words, pass/fail. This is the instrument the Gatekeeper evaluates against; fuzzy criteria produce fuzzy verdicts.

Applies an anti-overfitting check before committing to a task: "If this exact issue disappeared tomorrow, would the fix still be worthwhile?" If no, pick something more general.

**Permissions:** Read-only. Receives baseline test results and summarized history from the orchestrator as context.

### Worker

Executes the Scout's task. Writes code, creates a git commit. Does not freelance beyond the task.

Before writing, the Worker performs brief internal reasoning — list the files it will touch, search for callers of any symbol it will rename or change, then write. This is prompt-level expectation, not a separate role.

Can run tests during development as a fast feedback loop to self-correct before handing off. The orchestrator re-runs tests independently after — the Worker's test results are for its own iteration, not for the final verdict.

**Permissions:** Read + write + command execution inside the per-run [worktree + ASRT sandbox](./sandbox.md). Writes outside the worktree, network egress (when `runtime.network: "deny"`), and credential reads are kernel-blocked.

### Gatekeeper

The adversary. Critically evaluates the Worker's changes. Assumes the change is bad until proven otherwise. Checks for regressions by comparing post-work test results against the baseline. Never sees the Worker's self-assessment — only the diff, test results, and [diff-classifier](./decisions/002-diff-classifier.md) stats (code-vs-test line counts, assertion deltas). Treats simplification as a positive signal — equal functionality with less complexity is a keep, not a no-op. Treats test weakening concurrent with feature additions as suspect by default.

**Permissions:** Read-only. Receives test results and diff stats from the orchestrator.

### Retrospector (off-pipeline)

An off-pipeline agent, invoked manually via `npx evolving retrospect`. Reads the last N cycle log entries (default 20), clusters patterns across discards and idles (grouping on the discard `code`), and proposes edits to the agent prompts as a reviewable markdown artifact under `.evolving/retrospectives/`. Never writes to `.evolving/prompts/` — principle #4 holds. The human reviews and applies manually, closing the learning loop without breaching the separation of concerns between humans (who evolve prompts) and agents (who evolve the project).

**Permissions:** Read-only. Reads `evolving.log.jsonl` and `.evolving/prompts/*.md`. Writes only to `.evolving/retrospectives/`, which the orchestrator handles — the agent returns a structured output, not direct file writes.

### PR Writer (off-pipeline)

An off-pipeline agent, invoked manually via `evolving pr` after a run has accumulated kept commits. Reads the project goal, the list of commits on the run branch (augmented with Worker notes from the cycle log), and a diff-stat block, then returns a `{ title, body }` pair for a GitHub pull request. The orchestrator pushes the branch and forwards the output to `gh pr create`. Never runs during a cycle.

**Permissions:** Read-only over the worktree. No write access, no `Bash`. The orchestrator handles the `git push` and `gh pr create` calls.

---

## 4. Orchestrator

The orchestrator is plain TypeScript code (not an agent). It owns the pipeline, manages state, and enforces all safety boundaries.

**Key responsibilities:**

- **Runs the pipeline:** Scout → Worker → Gatekeeper, sequentially.
- **Runs authoritative tests:** The orchestrator runs tests at two fixed points — baseline (start of cycle) and post-work (after Worker). These are the results the Gatekeeper sees. The Worker may also run tests during its phase for its own feedback loop, but those results are not passed to the Gatekeeper.
- **Captures scalar metrics:** Runs each configured metric command at baseline and post-work, passes baseline/post-work values and deltas to the Gatekeeper as supporting evidence. Metric failures are recorded as null, never fail the cycle. See [decisions/005](./decisions/005-scalar-metrics.md).
- **Classifies the diff:** After the Worker phase, runs the deterministic [diff classifier](./decisions/002-diff-classifier.md) to produce code-vs-test line counts, assertion deltas, and test-deletion counts. Passes these stats to the Gatekeeper alongside the diff.
- **Enforces isolation:** Every cycle runs inside a per-run worktree at `.evolving/worktrees/<runId>/`; every spawned subprocess flows through ASRT (bwrap on Linux/WSL2, `sandbox-exec` on macOS). Filesystem and network policy is enforced at the OS level — the agent cannot escape its worktree even from a `runCommand` child. See [`sandbox.md`](./sandbox.md) and [decisions/015](./decisions/015-worktree-sandbox-architecture.md).
- **Enforces the test verdict:** The configured test command's exit code is authoritative ([decisions/030](./decisions/030-exit-code-authoritative-regression-gate.md)). A Gatekeeper `keep` is overridden to discard when post-work worsens the verdict relative to the baseline (a green→red transition, or more failing tests). When the baseline itself is red but the suite still runs, the orchestrator does not fail the cycle — it steers the Scout toward restoring a clean exit (climb-toward-green).
- **Manages git safety:** Creates a checkpoint at the start of each cycle. On any discard (Gatekeeper verdict or failure-origin), resets to checkpoint inside the worktree. Only operates on the run's `evolving/<runId>` branch. Never force-pushes, rebases, or touches the user's main branch.
- **Manages history:** Summarizes cycle history before passing to the Scout. Prevents context bloat. See [specification.md](./specification.md) §8 for the summarization strategy.
- **Validates structured output:** Each agent must return output matching an expected schema. Malformed output = a failure-origin discard (`code: "schema_invalid"`).
- **Synthesizes `learnings` for failures:** Every cycle log entry carries a `learnings` field (see [decisions/003](./decisions/003-unified-learnings-field.md)). Agents produce it for their own outcomes; the orchestrator produces it for failure-origin discards from the captured error and phase.

---

## 5. Cycle Lifecycle

```
1. STARTUP
   ├── Acquire lock — abort if another instance (same run) is running
   ├── Parse and validate config
   ├── Verify on evolving/<runId> branch inside the per-run worktree
   └── Enter loop

2. PREFLIGHT (orchestrator)
   ├── scrubBareRepoPlants(worktreeRoot, runId) — reject planted HEAD / objects /
   │   out-of-tree symlinks before any git invocation
   ├── Capture checkpoint at HEAD as rollback point for this cycle
   └── git reset --hard <checkpoint> — wipe uncommitted residue from a prior failure

3. SETUP-STALENESS (orchestrator)
   └── If config.setup.command is configured AND (installedSentinel missing OR
       markerFile hash != stored stamp) → run setup through the sandbox; on
       failure, discard with phase: setup (code: runtime_error)

4. BASELINE TEST (orchestrator)
   ├── Run tests, collect results + coverage
   ├── Non-zero exit with no tests run → discard (suite couldn't run; code: runtime_error)
   └── Non-zero exit but suite ran → climb-toward-green: constrain Scout to restore a clean exit

5. SCOUT PHASE
   ├── Explore codebase, pick one task
   └── If nothing to do → log idle, skip remaining phases. After repeated idle cycles, exit with warning.

6. WORKER PHASE
   └── Execute task, commit to evolving/<runId> branch

7. POST-WORK TEST (orchestrator)
   └── Run tests again, collect results

8. DIFF CLASSIFICATION (orchestrator)
   ├── scrubBareRepoPlants — re-check before each orchestrator-side git invocation
   └── Parse diff — produce code/test line counts, assertion deltas

9. GATEKEEPER PHASE
   └── Evaluate: keep or discard (sees diff + tests + classifier stats)

10. RESOLUTION
    ├── Keep → unless post-work regresses the verdict vs baseline (then forced discard); commit stays, log entry (with learnings)
    ├── Discard (Gatekeeper verdict) → scrub + git reset to checkpoint, log entry (with learnings)
    ├── Discard (failure at any phase) → scrub + git reset to checkpoint, log entry (orchestrator-synthesized learnings + typed code)
    └── Idle (from step 5) → log entry (with learnings), no git changes
```

---

## 6. Test-Health Guardrails

Evolving can be added to **any project**. Two orchestrator-enforced guardrails keep the suite from degrading as the agent works, without assuming anything about the project's coverage tooling — the configured test command's exit code is the only signal they rely on ([decisions/030](./decisions/030-exit-code-authoritative-regression-gate.md)):

1. **Regression gate.** A Gatekeeper `keep` is overridden to discard when post-work worsens the verdict relative to the baseline — a previously-clean command now exits non-zero, or more tests fail while climbing. A kept commit can never introduce a test or coverage failure the baseline didn't already have.
2. **Climb-toward-green.** When the baseline command is red but the suite still runs, the orchestrator doesn't fail the cycle — it makes restoring a clean exit the cycle's top priority and steers the Scout accordingly, across as many cycles as it takes.

Emphasis beyond "don't regress" — e.g. raising coverage on a project whose runner doesn't enforce it — is expressed in the project **goal**, not a hardcoded threshold. Evolving adapts to the project's own contract rather than imposing one.

---

## 7. State & Persistence

**What lives on disk:**

| File                                 | Purpose                                                      | Git tracked?    |
| ------------------------------------ | ------------------------------------------------------------ | --------------- |
| `.evolving/config.json`               | Goal, runtime, testing, setup, safety settings               | Yes             |
| `.evolving/prompts/*.md`             | System prompts per agent — human-editable "DNA". Shared across runs. | Yes      |
| `.evolving/skills/<phase>/<name>/SKILL.md` | Per-phase domain skills, human-authored. Loaded natively (no prompt injection); created on demand, shared across runs. See [skills.md](./skills.md). | Yes |
| `.evolving/worktrees/<runId>/`       | Per-run git worktree on `evolving/<runId>`                   | No (gitignored) |
| `.evolving/runs/<runId>/log.jsonl`   | Append-only cycle history for the run                        | No (gitignored) |
| `.evolving/runs/<runId>/lock`        | Per-run PID-keyed lockfile                                   | No (gitignored) |
| `.evolving/runs/<runId>/label`       | Optional human-readable run alias (single line)              | No (gitignored) |
| `.evolving/runs/<runId>/last-install` | SHA-256 stamp of the marker file at last successful install | No (gitignored) |
| `.evolving/runs/<runId>/violations/<cycle>.jsonl` | Per-cycle ASRT violation log                   | No (gitignored) |
| `.evolving/retrospectives/*.md`      | Retrospector output — suggested prompt edits for human review (filename includes runId) | No (gitignored) |

**What is NOT persisted:** Codebase analysis, agent conversation history, task backlogs, any derived state. If it's derivable, don't persist it.

**The human evolves the prompts. The agents evolve the project.** Clean separation of concerns.

---

## 8. Safety Model

### Enforcement, Not Suggestion

All safety boundaries are programmatic. The orchestrator enforces them at the tool level — agents cannot bypass them even if they try.

- **Worktree partition** — the agent's `cwd` is `.evolving/worktrees/<runId>/`, a real `git worktree` separate from the user's main checkout. Cycle reset is `git reset --hard <checkpoint>` + `git clean -fd .` inside the worktree.
- **Process sandbox** — every spawn flows through ASRT (bwrap on Linux/WSL2, `sandbox-exec` on macOS); filesystem and network policy enforced at the OS level. See [`sandbox.md`](./sandbox.md) and [decisions/015](./decisions/015-worktree-sandbox-architecture.md).
- **Timeout** — process-level kill (per-phase wall-clock budget).
- **Token budget** — per-cycle ceiling kills the cycle; cumulative lifetime cap stops the entire run.
- **Branch safety** — only operates on the run's `evolving/<runId>` branch; never touches the user's main branch.
- **No-progress limit** — if last N cycles produced no `keep`, the loop exits with a warning log.

### Failure recovery

Any failure at any phase — including test runner crashes — resets git to checkpoint, logs a failure-origin discard, and moves on. The system never halts on a single failure. Fully autonomous — no human handoff. If a task fails twice, the Scout moves on to something else.

### Git Safety

- Worker's commit is speculative: kept on success, dropped on failure.
- Orchestrator never force-pushes, rebases, or amends.
- Dirty git state at cycle start = refuse to proceed.

---

## 9. CLI Interface & Onboarding

```bash
npx evolving init                                                  # provisions a fresh per-run worktree; prints the runId
npx evolving run        [--run <runId> | --label <name>] [--once]  # runs the cycle loop against an existing run
npx evolving history    [--run <runId> | --label <name>] [--all] [--since <cycle>]
npx evolving retrospect [--run <runId> | --label <name>]           # analyze recent cycles, propose prompt edits for human review
npx evolving pr         [--run <runId> | --label <name>] [--base <branch>] [--dry-run]  # draft and open a GitHub PR from a run's kept commits
npx evolving merge      [--run <runId> | --label <name>] [--into <branch>]  # interactive merge of evolving/<runId> into the user's main branch
npx evolving list                                                  # enumerate runs; auto-cleans orphaned run dirs
npx evolving uninstall  [--run <runId> | --label <name>]           # remove a run's worktree, branch, and state dir
npx evolving label <runId> <name>                                  # assign / clear a human-readable run alias
npx evolving sandbox-violations [--run <runId> | --label <name>] [--cycle <n>] [--since <cycle>]
```

Every command that operates on an existing run accepts either `--run <runId>` (the 8-hex run identifier) or `--label <name>` (a user-assigned alias). When neither is passed and exactly one run exists, the command auto-resolves it; with multiple runs and no selector, the command lists the available runs and exits. See [decisions/016](./decisions/016-random-suffixed-runs.md) for the parallel-run model and [decisions/015](./decisions/015-worktree-sandbox-architecture.md) for the safety boundary collapse.

**`evolving init`** is the user's first interaction. It provisions a fresh per-run worktree under `.evolving/worktrees/<runId>/` and a per-run state tree under `.evolving/runs/<runId>/`. The command runs the sandbox preflight (bwrap on Linux, sandbox-exec on macOS — fails the run cleanly if neither is available), generates an 8-hex `runId`, acquires the run lock, creates the `evolving/<runId>` worktree, auto-detects the project's package manager from `package.json#packageManager` and lockfile markers, runs the detected setup command (e.g. `bun install --frozen-lockfile --ignore-scripts`, `npm ci --ignore-scripts`, `pipenv install`) through the sandbox, stamps the marker hash, scaffolds `.evolving/prompts/`, and ensures `.gitignore`. The user types the evolving goal and picks a runtime backend (and, for the API-key backend, picks a model from a curated list); the command writes `.evolving/config.json` populated with the detected `setup` block. Each step records a rollback hook so a partial failure leaves no state behind. On success, the command prints the `runId`. From there, `evolving run` starts the loop. See [specification.md §11](./specification.md#11-init-phase-details) for the file layout and the full procedure.

**`evolving history`** renders the cycle log as a table (cycle, status, duration, tokens, coverage before→after, task) with a summary footer (keep-rate, avg duration, cumulative tokens, coverage trend) and ASCII sparklines for the same series over time. When at least one cycle in the window has sandbox `violations` recorded, an extra Violations column surfaces the count and the top denied path. This is the project's transparency surface — it shows what the agents actually did, at what cost, with what effect.

**`evolving retrospect`** is how the human closes the learning loop. It invokes the Retrospector on the last N cycles (default 20), which clusters failure patterns and emits a markdown file under `.evolving/retrospectives/<ISO-timestamp>-<runId>.md` containing suggested edits to each agent's system prompt — rendered as unified diffs with rationale tied to log evidence. The human reviews and applies manually. Evolving never edits prompts on its own.

**`evolving pr`** drafts and opens a GitHub pull request from a run's kept commits. It invokes the PR Writer agent with the project goal, the commit list (decorated with Worker notes from the cycle log), and a diff-stat block; validates the `{ title, body }` output; pushes the branch to `origin`; and calls `gh pr create`. `--dry-run` prints the drafted PR and the prospective `gh` argv without pushing or creating anything. See [specification.md §15](./specification.md#15-evolving-pr-flow) for the full procedure.

**`evolving merge`** is how the human brings agent work back to their main branch. It shows the diff, asks for confirmation, and merges `evolving/<runId>` into the target branch (default `main`; override with `--into`). The orchestrator never touches the user's main branch on its own — if it advances while evolving is running, the human reconciles manually.

**`evolving list`** prints a per-run summary table — runId, label, lock state (`live (PID N)` / `stale` / `none`), branch HEAD, last-cycle status, recent violation count. It also reaps orphans: a run directory with no live lock and no registered worktree is auto-removed with a one-line stderr notice, so a crashed `init` cannot leave permanent debris.

**`evolving uninstall`** is the explicit cleanup. It refuses if the run holds a live lock; otherwise it removes the worktree, deletes the `evolving/<runId>` branch, and removes the run state dir. Re-running against an already-removed run is a no-op error (`run-not-found`) — idempotent at the script level.

**`evolving label <runId> <name>`** assigns a human-readable alias to a run; an empty `<name>` clears the existing label. Labels must be unique across active runs (self-overwrite is fine). The label lets the user type `evolving merge --label perf` instead of `--run a3f2c1d8`.

**`evolving sandbox-violations`** pretty-prints the per-cycle ASRT violation log so a user whose Makefile or build script tries to read a sandboxed path (e.g. `~/.aws/credentials`) can diagnose the failure without parsing JSON. `--cycle N` narrows to one cycle; `--since N` restricts to cycles `≥ N`; both filters AND when both are passed.

### What a run looks like

Per-phase time budgets ([specification.md §7](./specification.md#7-time-budget-allocation-defaults), Scout 5m / Worker 9m / Gatekeeper 3m) are ceilings, not averages. In practice, typical cycles complete well inside those caps plus the project's own test-suite duration. Rough calibration:

- **~4–8 minutes per cycle** on a project with a fast test suite; 15–25 minutes on a slow one.
- **~3–8 cycles per hour**, depending almost entirely on test-suite speed.
- **~25–60 cycles overnight** (8-hour run), of which a healthy project typically keeps 30–50%; the rest are discards or idles.

### Distribution

Evolving is distributed as an unscoped npm package `evolving`. The CLI is the only exported surface — consumers run it via `npx evolving <command>` or install globally. The published tarball contains only the built CLI plus `README.md` and `LICENSE`; the `wiki/` and source do not ship. ESM-only, targets Node ≥20.

---

## 10. Agent Runtime

The agent runtime is the pluggable boundary that drives each pipeline phase as an agent session. Three backends ship: `claude-code` (subprocess to Claude Code, uses the Claude subscription), `ai-sdk` (in-process Vercel AI SDK call, multi-provider via AI Gateway), and `codex` (subprocess to the OpenAI Codex CLI). The user picks via `runtime.backend` in `.evolving/config.json`. See [runtime.md](./runtime.md) for the invocation shape, tool wiring, and per-phase tripwires of each backend; [runtime-backend-survey.md](./runtime-backend-survey.md) surveys additional candidate backends not yet implemented.

---

## 11. Non-Goals (v1)

- **Multi-repo support** — evolving operates on a single repository.
- **PR creation or code review integration** — the agent commits to a branch; the human decides how to integrate.
- **Auto-deployment** — evolving never pushes to remote or triggers deploys.
- **Cloud service / hosted mode** — v1 is a local CLI tool only.
- **Autonomous prompt editing** — the Retrospector only *suggests* prompt edits; humans apply them. Automating this would collapse the human/agent separation of concerns that principle #4 relies on.
- **`evolving finalize` (v2 candidate, not built).** Post-process a long `evolving/<runId>` branch into a set of file-disjoint "clean" branches built from the merge-base, one per logical group — so `evolving merge` has reviewable PR-shaped units instead of dozens of tiny cycle commits. Named here so the idea isn't lost; design deferred.

---

## 12. Development

### Source layout

```
src/
├── cli.ts                  CLI entry point (thin; routes to commands).
├── schema/                 Zod v4 schemas — every module exports the schema,
│                           the inferred TypeScript type, and a JSON Schema
│                           (via `z.toJSONSchema`) for agent prompt injection.
├── diff-classifier/        Pure logic — classifies a `GitDiffSummary` into
│                           `DiffStats`. No filesystem, no git. See
│                           [decisions/002](./decisions/002-diff-classifier.md).
├── git/                    Impure git plumbing wrappers. The classifier's
│                           upstream — produces the `GitDiffSummary` it consumes.
├── agent-runtime/          Agent runtime primitives (loop detector, etc.).
└── util/                   Generic, domain-agnostic helpers grouped by
                            concern: `errors.ts`, `strings.ts`, `coerce.ts`.
```

**Helpers are grouped by concern, not split one-function-per-file.** Cross-cutting helpers that no single domain owns live in `src/util/<concern>.ts` — `errors.ts` (read info out of caught `unknown`), `strings.ts` (string shaping), `coerce.ts` (narrow `unknown` to a typed value). A helper that *does* belong to one domain lives with the module that owns its type, not in `util/` — e.g. `assertGitError` sits in `git/run-git.ts` beside the `GitError` it guards, and the adapter result/stderr builders sit in `agent-runtime/adapters/result.ts`. Add a new function to the module whose concern it shares; create a new file only when a genuinely new concern arrives. See [decisions/029](./decisions/029-grouped-helper-modules.md).

Tests are split into three tiers under `tests/`, each mirroring `src/`:

- **`tests/unit/`** — pure-function tests. No filesystem, no spawn, no git, no network. Cover schemas, pure transforms, and modules with all dependencies injected. Run in milliseconds.
- **`tests/integration/`** — single-module tests with real I/O. Real git via `withTempGitRepo`, real `spawn` for tools that shell out, real fs for persistence.
- **`tests/e2e/`** — multi-module flows that exercise the cycle pipeline or CLI commands end-to-end. Real git, real lockfile, real signal handlers — the agent runtime is the only mocked surface.

Shared helpers (e.g. `withTempGitRepo`) live under `tests/helpers/` and are not test files. Tier-specific scripts (`bun run test:unit` / `:integration` / `:e2e`) speed up local iteration; the full `bun test` is the authoritative gate (it's what enforces the 95% coverage floor).

### Quality gates

Every commit clears [Biome](https://biomejs.dev) (format + lint, recommended ruleset plus explicit denies for `noExplicitAny`, unused imports/variables, and `useImportType`/`useConst`) and a typecheck run against `tsconfig.test.json`. Every push runs the full Bun test suite with a 95% project-wide coverage floor (lines / functions / statements). CI mirrors the local gates. See [decisions/009](./decisions/009-quality-gates.md) for the toolchain choice.

---

## 13. Design Principles

1. **Forward-only pipeline.** The loop itself is the feedback mechanism.
2. **Measurable, discardable, repeatable.** Every cycle is an atomic unit with a clear outcome.
3. **If it's derivable, don't persist it.** Minimal state on disk.
4. **The human evolves the prompts. The agent evolves the project.**
5. **Enforce, don't suggest.** Safety-critical boundaries (worktree partition, ASRT process sandbox, branch safety, token budgets) are enforced programmatically at the OS or tool level — agents cannot bypass them. Quality rules (binary success criteria, simplification bias, anti-overfitting) are enforced by the Gatekeeper as adversarial review. Safety failures corrupt state; quality failures cost a cycle. The mechanism matches the blast radius.
6. **Scoped context, not accumulated context.** Each agent gets only what it needs.
7. **The system writes no code until it can verify that code.** Tests first, always.
8. **Fully autonomous.** No human handoff. If a task fails, move on.
9. **Creative, not mechanical.** Scout thinks like a senior developer with ownership.
10. **Simple over clever.** The orchestrator is a straightforward state machine. The intelligence lives in the agents and their prompts.
