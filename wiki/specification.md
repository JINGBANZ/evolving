# Specification

> Living document. Edit in place as the design evolves — do not append dated copies. The concrete side of [architecture.md](./architecture.md): schemas, pseudocode, config, prompt contracts.

---

## 1. Agent Output Schemas

Each agent must return output matching these schemas. Schemas are defined with [Zod](https://zod.dev) so they exist at runtime, not just compile time. The orchestrator calls `Schema.safeParse()` on every agent response:

- **Valid:** proceed to the next phase with the typed output.
- **Invalid:** feed the Zod error back to the agent verbatim as retry input ("field `successCriteria` is required"). **One retry only.** Second failure = discard the cycle (`code: "schema_invalid"`).

The JSON Schema exported from each Zod schema is injected into the corresponding agent's system prompt, so agents are given the explicit grammar rather than a prose description. This meaningfully improves reliability — agents follow schemas better than they follow English.

```typescript
// Scout — discriminated union. The Scout either proposes a task or declares idle.
type ScoutOutput = ScoutTaskOutput | ScoutIdleOutput

interface ScoutTaskOutput {
  kind: "task"
  what: string             // concise task title
  why: string              // why this is the highest-impact task right now
  where: string[]          // relevant file paths or areas the Worker should touch
  successCriteria: string  // binary, testable. One sentence, ≤12 words. Pass/fail when read back.
  scopeJustification: string  // one sentence: why this fits a single Worker session
  confusions?: string[]    // optional: short notes about genuinely ambiguous parts of the input
                           // that shaped this proposal. Retrospector clusters across cycles.
                           // Omit the field entirely when nothing was unclear.
}

interface ScoutIdleOutput {
  kind: "idle"
  learnings: string        // one sentence explaining why nothing surfaced this cycle, for the next Scout.
                           // Required — this is the learnings field on the resulting IdleEntry.
  confusions?: string[]    // optional, same as the task variant.
}

// Worker
interface WorkerOutput {
  commitHash: string    // the git commit created
  notes: string         // short description of what was done; the Gatekeeper reads this
                        // when evaluating diff classifier signals (e.g., justifying test edits)
  confusions?: string[] // optional: short notes about genuinely ambiguous parts of the task
                        // that shaped what the Worker did. Omit when nothing was unclear.
}

// Gatekeeper
interface GatekeeperOutput {
  status: "keep" | "discard"
  reason: string        // detailed justification
  simplification: boolean  // true if the change reduces complexity without regressing functionality
  learnings: string     // one to two sentences, written for the next cycle's Scout. On keep:
                        // what worked and where else it may apply. On discard: what failed
                        // and what a different approach might look like. See
                        // decisions/003-unified-learnings-field.md — required on every outcome
                        // the Gatekeeper produces.
  confusions?: string[] // optional: short notes about genuinely ambiguous signals (worker notes
                        // not justifying a flagged diff edit, scalar metrics moving in surprising
                        // directions, etc.) that shaped this verdict. Omit when nothing was unclear.
}
```

**Edge case — empty Worker diff:** If the Worker determines the task is already satisfied or produces no meaningful changes, it must still create a commit with a message explaining why. The Gatekeeper will see an empty diff and can decide to discard.

### Scout Anti-Overfitting Check

Before proposing a task, the Scout runs the self-check: "If this exact issue disappeared tomorrow, would the fix still be worthwhile?" Tasks that are hyper-specific to one edge case, or that micro-optimize without broader benefit, should be deprioritized in favor of changes that improve the codebase structurally. The Scout's system prompt enforces this at the articulation layer: if the answer is no, the Scout must return `{ kind: "idle", learnings }` rather than propose the task. The task-vs-idle choice *is* the anti-overfitting gate.

### Gatekeeper Simplicity Evaluation

The Gatekeeper sets `simplification: true` when a change reduces code complexity (fewer lines, removed duplication, clearer structure) without regressing test results. The evaluation rule: **equal functionality with simpler code is a keep, not a no-op.** The Gatekeeper should not discard a cycle solely because it "only" simplified — simplification is a first-class positive outcome.

### Success Criteria: Binary and Short

`ScoutTaskOutput.successCriteria` must be binary, testable, one sentence, and ≤12 words. This is a **quality rule enforced by the Gatekeeper**, not a programmatic schema check — see [architecture.md](./architecture.md) §12 principle #5. The intent is clarity of purpose at the articulation layer: the Worker executes against a sharp target, and the Gatekeeper evaluates against the same string verbatim. Fuzzy criteria are the most common cause of ambiguous verdicts.

Enforcement is two-point:
1. The **Scout's system prompt** states the rule as a hard requirement, with good/bad examples (see §14).
2. The **Gatekeeper's system prompt** includes a criterion-check step *before* diff evaluation: if `successCriteria` is not binary and testable, discard with reason `non-binary success criterion` and stop. This produces a distinct signal in the log that the Retrospector can cluster on and use to suggest Scout-prompt edits.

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
    promptFile: "scout" | "worker" | "gatekeeper"
    diff: string                     // unified diff against the current prompt file
    rationale: string                // one line tying the edit to a pattern above
  }>
}
```

The Retrospector is forbidden from writing to `.evolving/prompts/`. The markdown artifact is a human-review surface, not an auto-applied change.

### PR Writer (off-pipeline)

The PR Writer runs outside the cycle loop, invoked only by `evolving pr` after a run has accumulated kept commits. It reads the project goal, the commit list (with Worker notes from the cycle log), and a diff-stat summary, then returns a structured title and body for a GitHub pull request.

```typescript
// PR Writer — off-pipeline, never runs during a cycle
interface PrWriterOutput {
  title: string   // one line, ≤140 characters, imperative mood; Conventional-Commits prefix preferred
  body: string    // Markdown: one-paragraph summary, ## Commits bulleted list, ## Test plan checklist
}
```

The PR Writer does not write any files or push anything. The orchestrator forwards the structured output to `gh pr create`. See [§15](#15-evolving-pr-flow) for the full invocation flow, including the rebase + conflict-resolution step that runs before the PR Writer and reuses the Worker sandbox via a separate one-shot conflict-resolver agent ([ADR 025](./decisions/025-rebase-and-conflict-resolution-in-pr.md)).

### Init Agent (off-pipeline)

The Init Agent runs only during `evolving init`, after the user picks a backend and types a rough goal. Driven through the chosen backend and confined read-only to the freshly provisioned worktree, it rewrites the rough goal into a crisp, well-scoped statement and inspects the repository to propose the single test command the Gatekeeper should run each cycle.

```typescript
// Init Agent — off-pipeline, runs only at `evolving init`
interface InitAgentOutput {
  goal: string         // crisp, well-scoped rewrite of the user's rough goal
  testCommand: string  // the single command the Gatekeeper runs each cycle, inferred from the repo
}
```

The Init Agent does not write any files. The CLI validates the handoff and writes `.evolving/config.json` itself (the `goal` plus `testing.command`); the user confirms or overrides the proposed command first. See [§11](#11-init-phase-details) for the full init flow and [ADR 033](./decisions/033-agent-driven-init.md) for why init is agent-driven with a CLI-owned config write.

---

## 2. Agent Runtime Interface

```typescript
interface AgentRuntime {
  run(opts: AgentRunOptions): Promise<AgentResult>
}

interface AgentRunOptions {
  systemPrompt: string
  input: string
  role: "scout" | "worker" | "gatekeeper" | "retrospector" | "pr-writer"
  timeoutMs: number
  workingDir: string
  /**
   * Optional caller-owned AbortSignal. When provided, the adapter chains it
   * to its own internal AbortController so the spawned child (or in-process
   * SDK call) is killed promptly when the signal fires. A run cancelled this
   * way returns `status: "aborted"`. Adapters also short-circuit before
   * spawning when the signal is already aborted on entry.
   */
  signal?: AbortSignal
  // Additional fields (logPath, onActivity, role) are adapter-specific;
  // see runtime.md for each backend's wire shape.
}

interface AgentResult {
  output: string
  tokensUsed: number
  durationMs: number
  /**
   * - `ok`      — the agent produced a structured result.
   * - `stalled` — the runtime detected event-stream inactivity past its
   *               threshold and aborted. Distinct from `timeout`: stall =
   *               "agent stopped emitting events"; timeout = "wall-clock
   *               budget elapsed regardless of activity." Currently produced
   *               by the `claude-code` backend only.
   * - `timeout` — the wall-clock budget timer fired.
   * - `error`   — anything else (SDK error, non-stop finishReason, etc.).
   * - `aborted` — the caller-supplied `signal` fired; the child was killed
   *               and no result is available. Distinct from `stalled` /
   *               `timeout`, which are owned by the adapter's internal timers.
   */
  status: "ok" | "stalled" | "timeout" | "error" | "aborted"
}
```

### Backends

Three backends ship; the user picks via `runtime.backend` in `.evolving/config.json`:

- **`claude-code`** — shells out to the `claude` CLI as a fresh subprocess per phase. Uses the existing Claude subscription; no API key required.
- **`ai-sdk`** — bring-your-own-API-key. Calls AI SDK v6's `generateText` in-process against a provider-native package (e.g. `@ai-sdk/deepseek`). Takes `model: "<provider>/<model>"` (e.g. `"deepseek/deepseek-v4"`); the runtime resolves the prefix to a wired provider and reads the provider's own key from the environment (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, etc.). `evolving init` captures the key at setup time and writes it to `<repo>/.env` (gitignored).
- **`codex`** — drives the OpenAI Codex CLI as a fresh subprocess per phase via `codex exec --json`. Codex brings its own tool palette (shell + edit) and OS-level sandbox (Seatbelt on macOS, Landlock on Linux); the adapter sets `--sandbox=read-only` for Scout/Gatekeeper/Retrospector and `--sandbox=workspace-write` for Worker. The adapter assumes the user has already configured codex (e.g. via `codex login`); evolving does not capture or persist credentials. Per [ADR 018](./decisions/018-adapters-bring-their-own-tools.md).

### Orchestrator-side wrapper (`runAgent`)

The orchestrator does not call `AgentRuntime.run` directly. It calls `runAgent` (implemented in `src/agent-runtime/run-agent.ts`), which adds schema validation, one-shot retry, and system-prompt assembly. `runAgent` returns a discriminated `RunAgentResult`:

```typescript
type RunAgentResult<TOutput> =
  | { kind: "ok"; output: TOutput; rawOutput: string; tokensUsed: number; durationMs: number }
  | { kind: "schema-failed"; rawOutput: string; zodError: string; tokensUsed: number; durationMs: number }
  | { kind: "runtime-failed"; rawOutput: string; runtimeStatus: "stalled" | "timeout" | "error";
      tokensUsed: number; durationMs: number; previousSchemaError?: string }
  | { kind: "aborted"; rawOutput: string; tokensUsed: number; durationMs: number }
  // `aborted` — the caller-supplied signal fired during the run (first call or retry).
  // Distinct from `runtime-failed`: abort is "user requested stop", not a transient
  // failure worth surfacing as a failure-origin discard. The cycle does NOT retry an aborted run.
```

`runAgent` is called through a `RunAgentBase` context object shared by all five role helpers (`runScout`, `runWorker`, `runGatekeeper`, `runRetrospector`, `runPrWriter`). Relevant fields:

```typescript
interface RunAgentBase {
  runtime: AgentRuntime
  config: Config
  rolePrompts: Record<AgentRole, string>
  logPath: string
  workingDir: string
  preamble: PreambleContext
  /**
   * Optional caller-owned AbortSignal. Forwarded verbatim into every
   * `runtime.run(...)` call (first attempt + schema-retry). When the signal
   * fires, the adapter returns `status: "aborted"` and `runAgent` surfaces
   * it as `{ kind: "aborted" }` — no retry, no remapping to error.
   */
  signal?: AbortSignal
  // onActivity omitted here — see runtime.md
}
```

See [runtime.md](./runtime.md) for the invocation shape, tool wiring, tripwires, and maintenance invariants of each backend, and [runtime-backend-survey.md](./runtime-backend-survey.md) for evaluations of additional candidate backends.

---

## 3. Tool Permissions Per Agent

Each adapter brings its own tools and configures the agent process with role-derived OS isolation. The orchestrator does not assemble a tool palette; it tells the adapter the role, and the adapter emits the per-role configuration its host expects. See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md) for the rationale and [runtime.md](./runtime.md) for each adapter's wire shape.

### Per-role tool surface

| Role | Tools | Notes |
|------|-------|-------|
| **Scout** | `Read`, `Glob`, `Grep` | Read-only. No edit, write, or bash. |
| **Worker** | `Read`, `Edit`, `Write`, `Glob`, `Grep`, `Bash` | The only role with bash and write access. |
| **Gatekeeper** | `Read`, `Glob`, `Grep` | Read-only. Receives test results from the orchestrator as context. |
| **Retrospector** | `Read`, `Glob`, `Grep` | Read-only. Cycle-log access via a `Read` against `<runDir>/log.jsonl`, scoped by a path widening on the adapter's read-allow list. |
| **PR Writer** | `Read`, `Glob`, `Grep` | Read-only over the worktree. Off-pipeline; invoked by `evolving pr`, never by the cycle loop. Does not write files or push; the orchestrator handles `gh pr create`. |

The worktree is the agent's writable scope: the Worker writes inside it; Scout, Gatekeeper, and Retrospector read it; nothing escapes it. The boundary is a system property of the per-adapter sandbox, not a tool-layer convention.

### Per-adapter enforcement

The shape of the configuration is adapter-specific. The same role-to-permissions mapping flows through different surfaces depending on which backend is in use:

- **`claude-code`** — Bash runs in Claude Code's OS sandbox (Seatbelt on macOS, [bubblewrap](https://github.com/containers/bubblewrap) on Linux) at the kernel level; `Read`, `Edit`, `Write`, `Glob`, and `Grep` are gated by Claude Code's permission rules in-process. Both surfaces consume the same `sandbox.filesystem.{allow,deny}{Read,Write}` + `sandbox.network.allowedDomains` + `permissions.{allow,deny}` settings the adapter emits per role. See the [Claude Code sandboxing docs](https://code.claude.com/docs/en/sandboxing) for the host-side mechanism and [runtime.md](./runtime.md#backend-claude-code) for the role-to-settings mapping.
- **`codex`** — All tools run inside the Codex host's OS sandbox: Seatbelt on macOS, Landlock on Linux. The adapter sets `--sandbox=read-only` for Scout, Gatekeeper, and Retrospector and `--sandbox=workspace-write` for Worker — a single kernel-level confinement covers shell and file edits uniformly. See [runtime.md](./runtime.md#backend-codex).
- **`ai-sdk`** — No host sandbox is available. The adapter ships an empty `ToolSet`; it remains wired for power users who edit `.evolving/config.json` by hand but is hidden from `evolving init`'s interactive picker per the deferred-decision pattern in [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md).

---

## 4. Test Result Interface

```typescript
interface TestResult {
  passed: number
  failed: number
  skipped: number
  coverage: number          // percentage, 0-100
  raw: string               // full test output for agent context
  success: boolean          // true iff the test command exited 0 (ADR 030)
}
```

**`success` rules (ADR 030).** The configured test command's exit code is authoritative: `success = exit 0 && !timedOut && !aborted`. A non-zero exit — whether a failing test or a secondary gate the runner also enforces (bun coverage threshold, jest `--maxWorkers`, vitest `--bail`, lint-in-test) — is not success.

The orchestrator does not classify *why* the command failed here. It reads a non-zero exit **relative to the cycle baseline** (see §6): a green→red transition is a regression (the keep is discarded); an already-red-but-runnable baseline triggers climb-toward-green. `passed` is the "did the suite actually run" discriminator — a non-zero exit with `passed === 0` means the runner crashed before reporting (a genuine error), distinct from a red-but-runnable tree.

`coverage` is parsed best-effort and carried for observability (the `evolving history` trend/sparkline); it is not a gate. See [decisions/030](./decisions/030-exit-code-authoritative-regression-gate.md).

---

## 5. Log Entry Schema

```typescript
// Common fields — present on every log entry
interface CycleEntryBase {
  cycle: number                // monotonically increasing
  timestamp: string            // ISO 8601
  status: "keep" | "discard" | "idle"
  duration_s: number           // wall-clock time for entire cycle
  tokens: {                    // per-agent token usage (0 for agents that didn't run)
    scout: number
    worker: number
    gatekeeper: number
  }
  tests?: {                    // omitted only if the cycle failed before baseline ran
    baseline?: TestSnapshot    // always present unless the failure happened during baseline itself
    postWork?: TestSnapshot    // present when the Worker phase completed
  }
  learnings: string            // one to two sentences, written for the next cycle's Scout.
                               // Required on every entry type. See decisions/003-unified-learnings-field.md
                               // — producers: Gatekeeper for keep/discard, Scout for idle,
                               // orchestrator-synthesized for failure-origin discards.
  metrics?: ScalarStats        // configured scalar metrics captured at baseline and post-work.
                               // Omitted if no metrics are configured and LOC is unavailable.
                               // See decisions/005-scalar-metrics.md.
  confusions?: {               // per-source ambiguity notes from the agents that ran this cycle.
    scout?: string[]           // Each agent's `confusions` field verbatim. Buckets are individually
    worker?: string[]          // optional (omitted when an agent didn't run or had nothing to flag);
    gatekeeper?: string[]      // the field as a whole is omitted when every bucket is empty.
  }                            // The Retrospector clusters these across cycles to find recurring
                               // ambiguity by source — distinct from `learnings`, which is the
                               // per-cycle directed lesson for the next Scout.
  violations?: ViolationSummary // sandbox-layer denied-syscall summary for the cycle.
                               // Omitted when no violations occurred.
}

interface TestSnapshot {
  passed: number
  failed: number
  coverage: number             // 0-100
}

// Captured by the orchestrator per configured metric, at baseline and post-work.
// See decisions/005-scalar-metrics.md. `null` endpoints occur when the metric
// command failed, produced non-numeric output, or was skipped under
// `sampleEveryNCycles`. `direction` is omitted for observational metrics
// (e.g., LOC) whose good direction is task-dependent — the Gatekeeper does
// not weigh their delta.
interface ScalarStats {
  [metricName: string]: {
    baseline: number | null
    postWork: number | null
    direction?: "lower" | "higher"
    improved: boolean | null   // null if direction omitted or either endpoint is null
  }
}

// Status-specific fields
interface KeepEntry extends CycleEntryBase {
  status: "keep"
  commit: string               // git commit hash
  task: string                 // task title from Scout
  description: string          // factual record of what the Worker did (from WorkerOutput.notes).
                               // Distinct from `learnings`: description answers "what happened";
                               // learnings answers "what should the next Scout take from it."
  diffStats: DiffStats         // from the orchestrator diff classifier
}

// A discard covers two origins, distinguished by `code`:
//   - a Gatekeeper verdict (`rejected` / `regression`) — a candidate diff was
//     produced and the Gatekeeper, or the deterministic regression gate,
//     declined to keep it. `diffStats` and `task` are present.
//   - a cycle failure (`stalled` / `timed_out` / `token_budget_exhausted` /
//     `schema_invalid` / `runtime_error`) — the cycle aborted before reaching a
//     verdict. `task` may be null (a failure before the Scout) and `diffStats`
//     is omitted (no candidate survived). See decisions/032-merge-crash-into-discard.md.
interface DiscardEntry extends CycleEntryBase {
  status: "discard"
  code: DiscardCode            // machine-readable category — the Retrospector clusters on this
  task: string | null          // null if the cycle failed before the Scout produced a task
  reason: string               // free-form context: the Gatekeeper's rejection text, or the failure's error detail
  phase: "preflight" | "setup" | "baseline" | "scout" | "worker" | "test" | "diff-classifier" | "gatekeeper"
                               // the phase at which the cycle resolved to discard ("gatekeeper" for a verdict)
  diffStats?: DiffStats        // present on a Gatekeeper-path discard (preserved so the Retrospector can
                               // correlate discards with diff shape, e.g. test-weakening); omitted on a failure
}

// Distinct categories matter for the Retrospector — clustering by `code`
// separates "agent prompts are confusing" (schema_invalid) from "the gateway
// flaked again" (runtime_error) and "the change wasn't worth keeping"
// (rejected) without re-parsing the free-form `reason`.
// See decisions/014-typed-crash-reason.md and decisions/032-merge-crash-into-discard.md.
type DiscardCode =
  | "rejected"                // Gatekeeper judged the change not worth keeping
  | "regression"              // deterministic regression gate overrode a keep (see decisions/030)
  | "stalled"                 // runtime detected event-stream inactivity past its threshold; aborted
  | "timed_out"               // runtime fired its abort timer (wall-clock budget elapsed)
  | "token_budget_exhausted"  // safety.maxTokensPerCycle crossed after a phase returned
  | "schema_invalid"          // agent's structured output failed Zod validation even after retry
  | "runtime_error"           // anything else: SDK error, baseline test command couldn't run (exit non-zero with no tests reported), gateway flake, unexpected exception

interface IdleEntry extends CycleEntryBase {
  status: "idle"
  // `idle` covers two distinct situations:
  //   1. Scout returned `kind: "idle"` — nothing actionable this cycle.
  //      The `learnings` field is the Scout's own explanation.
  //   2. A caller-supplied AbortSignal fired mid-phase — the cycle was
  //      interrupted before it could produce a keep/discard. No commit
  //      was made. The `learnings` field identifies the phase that was
  //      interrupted (e.g., "cycle interrupted by caller during worker phase;
  //      no commit produced."). See [ADR 023](./decisions/023-idle-status-for-interrupted-cycles.md)
  //      for the rationale behind reusing `idle` rather than introducing a
  //      new status.
}

// Produced by the orchestrator's diff classifier after the Worker phase.
// See decisions/002-diff-classifier.md.
interface DiffStats {
  codeFilesChanged: string[]
  testFilesChanged: string[]
  codeLinesAdded: number
  codeLinesRemoved: number
  testLinesAdded: number
  testLinesRemoved: number
  assertionsAdded: number
  assertionsRemoved: number
  testsDeleted: number
}

// Top-5 ranked denied syscall paths captured by the sandbox layer during the cycle.
interface ViolationSummary {
  total: number                              // total violations across all syscalls
  topDeniedPaths: Array<{
    path: string
    count: number                            // > 0
    syscallCategory: "read" | "write" | "exec" | "network" | "other"
  }>                                         // max 5 entries
}

type CycleEntry = KeepEntry | DiscardEntry | IdleEntry
```

---

## 6. Orchestrator Pseudocode

```typescript
interface CycleDeps {
  config: Config
  history: readonly CycleEntry[]
  runtime: AgentRuntime
  // ... other fields (sandbox, paths, callbacks) ...
  /**
   * Optional caller-owned AbortSignal. Forwarded into every agent runtime
   * call and every `sandbox.spawn` call (runTests, runMetrics, setup).
   * When the signal fires mid-phase, the adapter returns `status: "aborted"`,
   * `runAgent` surfaces it as `{ kind: "aborted" }`, and the cycle
   * short-circuits: skips remaining phases (no Gatekeeper if Worker aborted,
   * no Worker if Scout aborted), does not commit, and returns an `IdleEntry`
   * with a `learnings` string identifying the interrupted phase.
   *
   * The cycle does NOT call `gitResetTo(checkpoint)` on the abort path —
   * that is the SIGINT handler's responsibility (see §9).
   */
  signal?: AbortSignal
}

async function runCycle(deps: CycleDeps): Promise<CycleEntry> {
  let task: ScoutTaskOutput | null = null
  let phase: string = "preflight"

  // Top-level pre-abort check: if the signal is already aborted before the
  // cycle starts, return an idle entry immediately without running baseline
  // tests or touching the sandbox.
  if (deps.signal?.aborted) {
    return idleEntry({ learnings: "cycle interrupted by caller before baseline; no commit produced." })
  }

  try {
    // Preflight: scrub bare-repo plants before any git or spawn touches the
    // worktree. A planted `HEAD` / `objects/` / out-of-tree symlink left by
    // a prior cycle would let the very next git invocation reinterpret the
    // working tree as a bare repo. Cheap (statSync of seven names + one
    // canonical-content check on `.git`); worth running on every transition
    // between agent and orchestrator phases.
    scrubBareRepoPlants(worktreeRoot, runId)
    const checkpoint = getCurrentCommitHash()
    gitResetTo(checkpoint)        // revert tracked residue from a prior cycle
    cleanWorktreeIfManaged()      // + wipe untracked residue (orphans); managed worktree only — see the gitResetTo scope note below

    // Setup-staleness: if config.setup.command is configured AND either the
    // installedSentinel is missing OR the markerFile's hash differs from the
    // stored stamp, run setup.command through the sandbox. On non-zero exit
    // (or timeout), throw → caught as a `phase: "setup"` failure-origin discard.
    phase = "setup"
    if (await needsReinstall(config.setup, lastInstallStamp)) {
      const r = await sandbox.spawn({ command: config.setup.command, cwd, timeoutMs, signal: deps.signal })
      if (r.exitCode !== 0 || r.timedOut) throw setupError(r)
      await updateLastInstallStamp(config.setup, lastInstallStamp)
    }

    phase = "baseline"
    // Baseline tests + metrics at cycle start — shared by Scout and Gatekeeper.
    // When this cycle's checkpoint tree is provably unchanged (the carried
    // baseline's commit equals `checkpoint` and no reinstall ran this cycle),
    // the orchestrator reuses the previous cycle's measurement rather than
    // running a fresh one; the Scout and Gatekeeper see identical values either way.
    // Sampled-out or carried-`null` metrics still fall back to a fresh run, so
    // a stale value never reaches the Gatekeeper. See [decisions/027](./decisions/027-baseline-carry-forward.md).
    // `signal` is threaded so SIGINT cancels a slow test run immediately.
    const reuse = carriedBaseline?.commit === checkpoint && !reinstalledThisCycle
    const baseline = reuse
      ? carriedBaseline.tests
      : await runTests(config.testing.command, { signal: deps.signal })
    const baselineMetrics = reuse
      ? carriedBaseline.metrics
      : await runMetrics(config.metrics, cycleNumber, { signal: deps.signal })

    // Baseline verdict (ADR 030). A non-zero exit with no parsed passes means
    // the suite couldn't run at all — a genuine error (failure-origin discard,
    // `code: "runtime_error"`). A non-zero exit that DID run is a red-but-runnable
    // tree: don't fail, enter climb-toward-green and steer the Scout to restore a clean exit.
    if (!baseline.success && baseline.passed === 0) throw baselineError(baseline)
    const scoutConstraint = baseline.success
      ? null
      : `The test command (\`${config.testing.command}\`) exits non-zero on the baseline tree. Top priority: a task that gets it back to a clean exit. Need not finish in one cycle.`

    phase = "scout"
    const scoutResult = await runScout(base, { ... })

    // Abort short-circuit: applies after every agent phase.
    if (scoutResult.kind === "aborted") {
      return idleEntry({ learnings: "cycle interrupted by caller during scout phase; no commit produced." })
    }
    if (scoutResult.kind !== "ok") throw toCrashCause(scoutResult)
    if (scoutResult.output.kind === "idle") {
      return idleEntry({ learnings: scoutResult.output.learnings })
    }
    task = scoutResult.output  // narrowed to ScoutTaskOutput

    phase = "worker"
    // Snapshot dirty paths before the Worker runs so the post-commit
    // assertion (below) only flags paths the Worker introduced. Pre-existing
    // dirt is exempt — a setup/baseline command's output this cycle, or the
    // user's scratch in a non-isolated run. The preflight reset+clean means
    // this is normally empty in the managed worktree.
    const preWorkerDirty = new Set(getDirtyPathsAtHead())
    const workerResult = await runWorker(base, { task })
    // Worker's commit step uses a path-scoped add — `git add <task.where...>`,
    // NEVER `git add -A` / `git add .` (over-stages), NEVER `git commit -am`
    // or `git add -u` (under-stages — silently drops new files). The Worker
    // may touch files beyond `task.where` (subject to the tool layer's
    // cwd-scope and `.git/` checks); the Gatekeeper sees this via DiffStats
    // and weighs scope creep accordingly.
    if (workerResult.kind === "aborted") {
      return idleEntry({ learnings: "cycle interrupted by caller during worker phase; no commit produced." })
    }
    if (workerResult.kind !== "ok") throw toCrashCause(workerResult)

    // Post-Worker worktree-cleanliness assertion. The Worker is contracted to
    // commit every file it touched; any path dirty *after* its commit that
    // wasn't dirty before means under-staging — the commit ships incomplete
    // while the on-disk worktree still has the missing file, so post-work
    // tests would pass against a tree the committed code can't reproduce.
    // Crash so the gap surfaces instead of letting the Gatekeeper `keep` a
    // busted commit. A genuine orphan can't reach here as pre-existing dirt:
    // the preflight clean (§6) wiped it, so if the Worker re-creates and
    // under-stages it, it appears as *new* and is caught (ADR 028). Scrub
    // before the `git status` invocation per S-R3-3.
    scrubBareRepoPlants(worktreeRoot, runId)
    const newDirty = getDirtyPathsAtHead().filter(p => !preWorkerDirty.has(p))
    if (newDirty.length > 0) {
      throw { kind: "runtime_error", message: `Worker commit incomplete: working tree dirty after commit (${newDirty.join("; ")})` }
    }

    // Orchestrator runs authoritative tests against the committed tree
    // (the assertion above guarantees worktree == HEAD modulo pre-existing
    // dirt). Worker may have run tests too, but these are the official results.
    phase = "test"
    const testResults = await runTests(config.testing.command, { signal: deps.signal })
    const postWorkMetrics = await runMetrics(config.metrics, cycleNumber, { signal: deps.signal })
    const scalarStats = mergeMetrics(baselineMetrics, postWorkMetrics)  // ScalarStats — see §5

    phase = "diff-classifier"
    // Scrub before every orchestrator-side git invocation: the agent may
    // have planted a bare-repo file during its phase, and the next git
    // call would reinterpret the worktree root if it survived.
    scrubBareRepoPlants(worktreeRoot, runId)
    const diffStats = classifyDiff(
      getDiff(checkpoint),
      getTestFilePatterns(config),
    )

    phase = "gatekeeper"
    const verdict = await runGatekeeper(base, { ... })
    if (verdict.kind === "aborted") {
      return idleEntry({ learnings: "cycle interrupted by caller during gatekeeper phase; no commit produced." })
    }
    if (verdict.kind !== "ok") throw toCrashCause(verdict)

    // Deterministic regression gate (ADR 030): the test command's exit code
    // is authoritative, so a keep that worsens the verdict relative to the
    // baseline is overridden to discard regardless of the Gatekeeper's
    // judgement (same spirit as the diff classifier).
    //   - baseline green → post-work non-zero: regression
    //   - baseline red (climbing) → more failing tests than baseline: regression
    const regression =
      (baseline.success && !testResults.success) ? "the test command passed on the baseline tree but exits non-zero after this change" :
      (!baseline.success && testResults.failed > baseline.failed) ? `failing tests increased from ${baseline.failed} to ${testResults.failed} relative to the baseline` :
      null
    if (verdict.output.status === "keep" && !regression) {
      return keepEntry({
        commit: getCurrentCommitHash(),
        task: task.what,
        description: workerResult.output.notes,
        diffStats,
        metrics: scalarStats,
        learnings: verdict.output.learnings,
        ...
      })
    } else {
      gitResetTo(checkpoint)
      return discardEntry({
        code: regression ? "regression" : "rejected",
        task: task.what,
        reason: regression ?? verdict.output.reason,
        phase: "gatekeeper",
        diffStats,
        metrics: scalarStats,
        learnings: verdict.output.learnings,
        ...
      })
    }
  } catch (error) {
    gitResetTo(checkpoint)
    // A failure-origin discard: a typed failure `code`, no diffStats.
    return discardEntry({
      code: synthesizeCrashLearnings(phase, error).code,
      task: task?.what ?? null,
      reason: error.message,
      phase,
      learnings: synthesizeCrashLearnings(phase, error).learnings,
      ...
    })
  }
}
```

**Abort short-circuit rule.** When `deps.signal` fires during any agent phase, `runAgent` surfaces `{ kind: "aborted" }` and `runCycle` immediately returns an `IdleEntry`. Remaining phases are skipped — if the Scout aborted, neither the Worker nor the Gatekeeper run; if the Worker aborted, the Gatekeeper does not run and no commit is made. The `learnings` string identifies the interrupted phase (e.g., `"cycle interrupted by caller during worker phase; no commit produced."`). The cycle does **not** call `gitResetTo` on the abort path; that is the SIGINT handler's responsibility (see §9).

**`gitResetTo(checkpoint)` scope.** Implemented as `git reset --hard <checkpoint>` — restores all tracked files to the checkpoint state. The primitive itself never calls `git clean`; whether a clean is paired with it depends on where the cycle runs:

- **Managed worktree** (the production shape, `.evolving/worktrees/<run>/`): the **preflight** reset (cycle start) is paired with `git clean -fd` (no `-x`, so `.gitignore` is honored — `node_modules/`, `coverage/`, and `.evolving/` survive). This is the single chokepoint that gives every cycle a pristine starting tree no matter how the previous one ended (keep, discard, or idle). It wipes untracked agent residue — a prior cycle's uncommitted Worker writes, or files a post-work test/metric command left behind on a keep — before it can become an *orphan* that fools the next Scout or gets imported by a kept commit. The worktree holds no user scratch, so cleaning it is safe. The discard resets within a cycle do not themselves clean; the next cycle's preflight does. See [ADR 028](./decisions/028-clean-managed-worktree-on-reset.md).
- **User's own checkout** (non-isolated runs): the reset is **not** paired with a clean. The user's uncommitted work (editor tabs, scratch notes, local configs) lives outside evolving's tracked paths and a cycle's failure must not destroy it.

The lockfile, log, and anything under `.evolving/` that's gitignored survive unchanged in both shapes.

**`synthesizeCrashLearnings(phase, cause)`.** Deterministic classifier keyed on `phase` and a structured `CrashCause` discriminated union. Returns both the machine-readable `code` (the failure subset of `DiscardCode`) and a one-sentence human `learnings` string for the failure-origin discard. See [decisions/003](./decisions/003-unified-learnings-field.md) for the learnings field, [decisions/014](./decisions/014-typed-crash-reason.md) and [decisions/032](./decisions/032-merge-crash-into-discard.md) for the code taxonomy.

`CrashCause` shape (constructed at every orchestrator throw site):

```typescript
type CrashCause =
  | { kind: "stalled" }
  | { kind: "timed_out" }
  | { kind: "token_budget_exhausted" }
  | { kind: "schema_invalid"; rawOutput: string; zodError: string }
  | { kind: "runtime_error"; message: string }
```

Sentence shape per `(phase, cause.kind)`:
- `runtime_error` on `preflight`: `"Cycle preflight rejected the worktree state: <message> — the previous cycle may have left a tampered symlink or planted git file; investigate or run \`evolving uninstall --run <random>\`."`
- `runtime_error` on `setup`: `"Setup command failed: <message> — the next cycle's Scout should avoid changes to package metadata until the install path is healthy."`
- `runtime_error` on `baseline` / `test`: `"Test runner crashed with <message> — the project's own test setup is broken; a human should fix before further cycles can be judged."`
- `runtime_error` on `worker`: `"Worker phase crashed (<message>) — next Scout should narrow scope or try a different approach."` Tool rejections do not appear here — they surface to the agent as `{ isError: true }` tool results, not runtime exceptions, so the agent decides how to react. If a tool rejection ever becomes a hard crash, extend `CrashCause` with a typed `tool_violation` kind rather than re-introducing string sniffing.
- `schema_invalid` on `scout`: `"Scout produced malformed output (<zodError>) — prompt may need a schema-reminder clause."`
- `schema_invalid` on `gatekeeper`: `"Gatekeeper produced malformed output (<zodError>) — prompt may need tightening around GatekeeperOutput schema."`
- `stalled` on `worker`: `"Worker phase stalled — no agent events for the inactivity threshold; the runtime aborted. Likely a stuck inference or tool-loop; next Scout should narrow scope or try a different angle."`
- `timed_out` on `worker`: `"Worker phase timed out — task was likely too large or stuck; next Scout should narrow scope."`
- `token_budget_exhausted` on `worker`: `"Worker phase exceeded token budget — task was likely too large or stuck; next Scout should narrow scope."`
- `runtime_error` on `diff-classifier`: `"Diff classifier failed to parse the unified diff (<message>) — likely a novel file-type; testFilePatterns or the parser needs an update."`

---

## 7. Time Budget Allocation (defaults)

| Phase            | Budget     | Rationale                                 |
|------------------|------------|-------------------------------------------|
| Baseline test    | not capped | Depends on test suite — measured, not budgeted |
| Scout            | 5 min      | Reading + reasoning + scope decision, no writing |
| Worker           | 9 min      | Bulk of the work — writing code           |
| Post-work test   | not capped | Same test suite as baseline               |
| Diff classifier  | not capped | Deterministic, runs in milliseconds       |
| Gatekeeper       | 3 min      | Reading diff + stats, evaluating test results |

**How the budgets are enforced.** Each `timeBudget.<phase>` entry is a **hard per-phase wall-clock cap**: the orchestrator kills the agent process when its phase exceeds the budget, resolves the cycle as a failure-origin discard (`code: "timed_out"`) with `phase: <name>`, and moves on. `runtime.timeoutMinutes` is the **whole-cycle cap** (agent phases + tests + classifier); a cycle that somehow outruns the sum of its per-phase budgets (e.g., a pathological test suite) still gets killed by the outer cap.

---

## 8. History Summarization Strategy

The cycle history (`evolving.log.jsonl`) can grow large over many cycles. The orchestrator summarizes it before passing to the Scout:

- **Last 20 entries:** passed in full, **including the `learnings` field on every entry** (keep, discard, idle — see [decisions/003](./decisions/003-unified-learnings-field.md)). This is the primary narrative memory — every cycle contributes one directed lesson for the next Scout.
- **Older entries:** compressed to a summary — counts by status, list of kept task titles, list of tasks that were discarded twice (so Scout knows what to avoid), and a bulleted "things to remember" list drawn from the `learnings` of older cycles (mixing discards and keeps — whichever produced reusable lessons). Double-discards are computed from Gatekeeper-path discards within the older block; recent-block discards are visible in full and need not be aggregated.
- **If even the summary exceeds a token threshold** (configurable, default 4000 tokens): truncate oldest summaries first. The "things to remember" list is preserved preferentially — it is the highest-signal-per-token part of the history. As a final defense-in-depth fallback, if recent + remembrance still exceeds the cap, only the recent block survives — the directed lessons in the recent block are the primary signal the next Scout needs.

The Scout never reads the raw log file directly. The orchestrator always mediates.

---

## 9. Concurrency & Locking

Only one evolving process can run **per run** at a time. Different runs can run in parallel — each run lives on its own `evolving/<runId>` branch in its own worktree. See [decisions/016](./decisions/016-random-suffixed-runs.md).

- On startup, the orchestrator creates the lockfile at `.evolving/runs/<runId>/lock`, containing `{ pid, startedAt, runId }`.
- On exit (clean or crash), the lock is released in the `finally` block.
- If a lock exists at startup: check if the PID is still alive. If yes, refuse to start that run. If the process is dead (stale lock), remove it and proceed with a warning.

### Two-stage Ctrl+C (`evolving run`)

`evolving run` handles SIGINT with a two-stage protocol so users can interrupt cleanly without always forcing a hard abort. See [ADR 023](./decisions/023-idle-status-for-interrupted-cycles.md) for the design rationale.

**First SIGINT (graceful):**

- Prints: `"received SIGINT — finishing current cycle then exiting (press Ctrl+C again to abort now)"`
- Sets an `interrupted` flag. The in-flight cycle runs to completion on its own (keep / discard / idle). This is only possible because the agent CLI is spawned in its own process group (`detached`), so the terminal's SIGINT — delivered by the OS to evolving's whole foreground group — does not reach the agent directly; see [ADR 023](./decisions/023-idle-status-for-interrupted-cycles.md).
- The loop boundary check exits naturally after the cycle finishes.
- The worktree is **not** reset — the cycle completed legitimately.
- The lock is released in the natural `finally` path.
- The 8-second safety-net timer is **not** armed (the cycle is still running; a forced exit would kill it mid-flight).

**Second SIGINT (hard abort):**

- Prints: `"received SIGINT again — aborting now"`
- Aborts the top-level `AbortController` (`runAbort`). The signal propagates through `CycleDeps.signal` into every agent adapter and `sandbox.spawn` call.
- The adapter returns `status: "aborted"`; the cycle short-circuits to an `IdleEntry` per the abort short-circuit rule in §6.
- The `finally` block runs `scrubBareRepoPlants` then `git reset --hard <currentCheckpoint>`, reverting all tracked files to the last cycle's commit. Untracked files in the worktree are **not** removed (`git clean` is never called).
- The lock is released, signal handlers are removed.
- An `.unref()`'d `process.exit(130)` fallback is armed with an 8-second delay (`HARD_ABORT_GRACE_MS = 8_000`). The natural unwind normally exits first; the fallback fires only if the cleanup path is wedged (e.g., a stuck adapter). Being `.unref()`'d means it does not prevent the process from exiting sooner if the event loop drains naturally.

**Third+ SIGINT:** re-entrancy guard — swallowed silently. The abort controller has already fired; additional signals would only produce duplicate log lines.

**SIGTERM:** always behaves as the hard path (second SIGINT). Service managers send SIGTERM as their only signal; there is no "polite" SIGTERM equivalent. SIGTERM sets both `interrupted` and `aborted`, aborts `runAbort`, and reports `{ armFallback: true }`. A subsequent SIGTERM or SIGINT is swallowed by the same re-entrancy guard as the third+ SIGINT case: `aborted` is already true, the controller has already fired.

**Hard-abort reset scope:** `git reset --hard <checkpoint>` restores all tracked files. `git clean` is never called. Untracked files (editor scratch, `.env`, build artifacts, lock file, log) survive the reset unchanged.

**Pre-cycle reach:** `runAbort.signal` is also threaded into `runBaselinePreflight` so a hard SIGINT (or SIGTERM) during the pre-loop baseline test invocation kills the test subprocess instead of waiting on its full timeout. No reset runs in this case — the cycle loop has not opened yet, so there is no per-cycle checkpoint to reset to.

---

## 10. Configuration Schema

```json
{
  "version": 1,
  "goal": "Help this app attract more users by improving UX, performance, and reliability",
  "testing": {
    "command": "npm test -- --coverage"
  },
  // Pick one of:
  //   { "backend": "claude-code", ... }                 — Claude Code subprocess
  //   { "backend": "ai-sdk", "model": "<provider>/<model>", "maxSteps"?: <int>, ... }
  //                                                    — in-process AI SDK call (AI Gateway)
  "runtime": {
    "backend": "claude-code",
    "timeoutMinutes": 15,
    "timeBudget": {
      "scout": 5,
      "worker": 9,
      "gatekeeper": 3
    },
    "network": "allow",            // "allow" | "deny" — sandbox network policy. Optional; default "allow".
    "allowedDomains": ["api.anthropic.com", "registry.npmjs.org"],
                                   // Hosts the agent's bash sandbox can reach, threaded into claude-code's
                                   // inline --settings as sandbox.network.allowedDomains. Optional;
                                   // dispatcher falls back to ["api.anthropic.com"] when omitted.
                                   // See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md).
    "env": {
      "passthrough": ["PATH", "HOME"]  // env vars forwarded into the sandbox by name. Optional; default [].
    }
  },
  "setup": {                       // Optional. Skipped entirely when omitted.
    "command": "bun install",
    "markerFile": "bun.lock",      // Re-run setup when this file's hash changes.
    "installedSentinel": "node_modules"  // Re-run setup when this path is missing.
  },
  "diff": {                        // Optional. Falls back to a built-in default when omitted.
    "testFilePatterns": ["**/*.test.ts", "**/*.spec.ts", "**/tests/**"]
  },
  "safety": {
    "maxCyclesWithoutProgress": 5,
    "maxTokensPerCycle": 3000000,
    "maxTotalTokens": 50000000
  },
  "retrospect": {
    "windowSize": 20
  },
  "metrics": {
    "lint":       { "command": "npm run lint:count --silent",  "direction": "lower" },
    "bundle":     { "command": "node scripts/bundle-size.mjs", "direction": "lower" },
    "lighthouse": { "command": "node scripts/lighthouse.mjs",  "direction": "higher", "sampleEveryNCycles": 10 }
  }
}
```

### Scalar metrics

Each entry in `metrics` declares a named scalar — a command that prints a single number, an **optional** `direction` (`"lower"` or `"higher"` is better), and an optional `sampleEveryNCycles: N` that runs the metric only on cycles where `cycleNumber % N === 0`. Between samples, endpoints are `null` and the Gatekeeper treats the metric as unchanged. See [decisions/005](./decisions/005-scalar-metrics.md) for the rationale and Gatekeeper semantics (directional scalars are supporting evidence, not a hard gate).

**Directional vs observational.** A metric with `direction` set is *directional* — the Gatekeeper weighs post-work regressions as suspicion against a keep. A metric with `direction` omitted is *observational* — captured and trend-rendered in `evolving history`, but not fed into Gatekeeper weighing. Use observational for volume metrics (LOC, bundle size, dep count) whose expected direction depends on the task; use directional for quality aggregates (coverage, lint count, type errors, Lighthouse, latency, benchmark ms) whose good direction is task-independent.

Metric commands spawn through the per-cycle [sandbox](./sandbox.md), the same isolation gate `runCommand` and `runTests` use. A metric command that exits non-zero, prints non-numeric output, or times out records `null` for that cycle; the cycle continues. **Pipelines must be wrapped in a script** (`node scripts/loc.mjs` instead of `tokei … | jq …`) — see [decisions/012](./decisions/012-no-compound-metric-commands.md).

**Built-in, default-on, always attempted:** these are computed by the orchestrator directly, not through user-config `metrics[*]` entries.

- `loc` — computed via `tokei` (preferred) with `cloc` as fallback. If neither is on PATH, the orchestrator logs `"LOC metric unavailable — brew install tokei to enable"` once per run and omits the metric.
- Coverage remains in the `tests.*.coverage` path of the log entry; `evolving history` renders it as one of the metric sparklines for uniform display.

Test-file globs are consumed by the [diff classifier](./decisions/002-diff-classifier.md) to separate code changes from test changes. Consumers resolve them via the `getTestFilePatterns(config)` helper, which prefers `diff.testFilePatterns` and otherwise returns a built-in default. Language-specific assertion regexes are built in per detected language and not configurable from this file.

### Enforcement Model

The agent path and the orchestrator path are confined by separate sandbox layers. Adapters confine the agent process per role; the orchestrator's own subprocesses (`runTests`, `runMetrics`, `setup`) flow through `@anthropic-ai/sandbox-runtime` (ASRT) under [ADR 017](./decisions/017-asrt-process-sandbox.md). The same `ViolationSummary` schema unifies events from both surfaces in the cycle log.

| What                                         | Enforced by                | How                                              |
|----------------------------------------------|----------------------------|--------------------------------------------------|
| Path stays inside cwd (agent path)           | Adapter sandbox            | claude-code: `sandbox.filesystem.allow{Read,Write}` rules feed both Claude Code's permission gate (`Read`/`Edit`/`Write`/`Glob`/`Grep`) and the OS sandbox confining `Bash`. codex: `--sandbox=read-only|workspace-write` confines every tool via Seatbelt (macOS) or Landlock (Linux). See [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md). |
| `.git/` write protection (agent path)        | Adapter sandbox            | claude-code: `sandbox.filesystem.denyWrite` includes `<worktree>/.git`. codex: `workspace-write` doesn't extend write capability outside the worktree. |
| Path stays inside cwd (orchestrator path)    | ASRT                       | `runTests`, `runMetrics`, and `setup` spawn through `SandboxManager.spawn()`; bwrap (Linux) / sandbox-exec (macOS) confines writes to the worktree. [ADR 017](./decisions/017-asrt-process-sandbox.md). |
| Process isolation (agent bash)               | Adapter sandbox            | claude-code: Claude Code's host sandbox (Seatbelt on macOS, bubblewrap on Linux), kernel-level. codex: `--sandbox=workspace-write` (Seatbelt/Landlock), kernel-level. [ADR 019](./decisions/019-claude-code-sandbox-supersedes-runcommand.md). |
| Process isolation (orchestrator spawns)      | ASRT                       | bwrap (Linux) / sandbox-exec (macOS) for `runTests`, `runMetrics`, and `setup`. |
| Timeout / abort                              | Orchestrator               | Per-phase + whole-cycle timers; `AbortController` on the agent subprocess. `SandboxManager.spawn` accepts an optional `signal?: AbortSignal` that chains into its per-call timeout controller — an external abort kills the spawned child immediately (same result shape as a wall-clock timeout). The cycle threads its `CycleDeps.signal` through all `spawn` calls so SIGINT tears down test-runner / metrics / bash-tool subprocesses alongside the agent. |
| Verdict regression gate                      | Orchestrator               | Overrides a Gatekeeper `keep` when post-work worsens the test command's exit verdict vs the baseline ([ADR 030](./decisions/030-exit-code-authoritative-regression-gate.md)). |
| Climb-toward-green                           | Orchestrator               | A red-but-runnable baseline steers the Scout to restore a clean exit instead of failing the cycle. |
| Test command                                 | Orchestrator + ASRT        | Orchestrator runs authoritative tests via `SandboxManager.spawn()`; Worker may also run tests in-cycle for self-correction (confined by the adapter sandbox). |
| Token budget                                 | Orchestrator               | Kills cycle if token ceiling exceeded. Counts uncached input + cache-creation + cache-read + output — cache-read tokens are billed less than uncached input but still consume rate-limit volume against the user's subscription. |
| No-progress limit                            | Orchestrator               | Exits loop with warning if last N cycles produce no `keep`. |
| Branch safety                                | Orchestrator               | Verifies the run's `evolving/<runId>` branch before and after each phase. |
| Test-weakening guard                         | Orchestrator (diff classifier) + Gatekeeper prompt | Classifier produces `DiffStats`; Gatekeeper treats `assertionsRemoved > 0` or `testsDeleted > 0` alongside added code as suspect. |
| Scalar metric commands                       | Orchestrator + ASRT        | Metric commands spawn through `SandboxManager.spawn()`; failures record `null`, never fail the cycle. |
| Goal                                         | Agent prompt               | Injected into Scout's system prompt. |

### Tool Filter Precedence

Multiple layers can answer "is this tool call allowed?" The layers apply strictest first. A call must pass **every** applicable layer to succeed.

| Order | Layer | Source | Can be overridden? |
|-------|-------|--------|-------|
| 1 | Adapter sandbox (agent path) | Per-role configuration the adapter emits — claude-code's inline `--settings` JSON (`sandbox.filesystem.{allow,deny}{Read,Write}`, `sandbox.network.allowedDomains`, `permissions.{allow,deny}`); codex's `--sandbox=read-only|workspace-write` flag. Confines the agent process at the kernel level (`Bash` for claude-code; all tools for codex) and via the host's permission gate for claude-code's file tools. | By editing the role-to-config mapping in the adapter (see [runtime.md](./runtime.md)). |
| 2 | ASRT sandbox (orchestrator path) | Per-cycle [`SandboxManager`](./sandbox.md) wrapping `runTests`, `runMetrics`, and `setup`. bwrap on Linux, sandbox-exec on macOS. Disjoint from layer 1 — applies only to orchestrator-spawned processes. [ADR 017](./decisions/017-asrt-process-sandbox.md). | By editing `buildSandboxProfile` inputs. |

The two layers are disjoint by construction: layer 1 governs every byte the agent process can read or write; layer 2 governs every byte the orchestrator's own subprocesses can touch. There is no "framework-disallowed" tier above them — the agent never reaches the orchestrator's filesystem APIs, and the orchestrator never tunnels agent intent through its own spawns. If a contributor finds themselves wanting a third layer to police one of these two, that is a signal the design is wrong.

---

## 11. Init Phase Details

### `evolving init`

The CLI dispatcher verifies `cwd` is inside a git work tree before invoking any command; an evolving project is a git repo by construction, so a non-repo cwd exits 1 with a friendly message before any work begins.

`evolving init` provisions a fresh per-run worktree and the run's state tree. The procedure runs in order; every step that mutates state records a rollback hook, and a failure walks the hooks back so a partial init leaves no state behind:

1. **Sandbox preflight.** Verify `bwrap` (Linux/WSL2) or `sandbox-exec` (macOS) is on PATH; refuse on Windows-native. A misconfigured host fails before any disk write.
2. **Reftable refusal.** If `git config --get extensions.refStorage` reports `reftable`, abort — v1's bind-mount strategy assumes a ref-files backend.
3. **Generate `runId`.** 8 hex characters from `crypto.randomBytes(4)`. On `EEXIST` collision, retry up to 8 times.
4. **Lock acquisition.** Atomic `O_CREAT|O_EXCL` write of `<userRepoRoot>/.evolving/runs/<runId>/lock` with `{ pid, startedAt }`. The lock guards init-time install; it is released before init returns.
5. **Worktree provisioning.** `git worktree add -B evolving/<runId> <userRepoRoot>/.evolving/worktrees/<runId> HEAD`, pre-create the loose ref `refs/heads/evolving/<runId>`, and set `gc.auto = 0` on the worktree.
6. **Setup auto-detection.** Inspect the worktree root: a `package.json#packageManager` value (e.g. `"bun@1.x"`) wins over any lockfile present; otherwise the first matching lockfile / marker file selects the ecosystem (`bun.lock` → bun, `pnpm-lock.yaml` → pnpm, `package-lock.json` → npm, `Pipfile.lock` → pipenv, `poetry.lock` → poetry, `Gemfile.lock` → bundler, etc.). Multiple unrelated ecosystems (e.g. bun + poetry) fail-closed and ask the user to set `setup` manually.
7. **Setup spawn.** Run the detected install command (e.g. `bun install --frozen-lockfile --ignore-scripts`, `npm ci --ignore-scripts`, `pipenv install`) through the per-cycle sandbox. JS install commands carry `--ignore-scripts` by default — `prepare` / `postinstall` hooks (husky and friends) write to `.git/config`, which the sandbox correctly denies; users with native modules to compile override `setup.command` in their config. Non-zero exit aborts and rolls back the worktree.
8. **Last-install stamp.** Write `<runDir>/last-install` with the SHA-256 of the marker file (e.g. `bun.lock`) so the cycle's setup-staleness check can detect future drift.
9. **Config + prompts scaffold (agent-driven).** When `.evolving/config.json` is missing, the user picks a **runtime backend** (Claude Code subprocess or OpenAI Codex CLI; the bring-your-own-API-key `ai-sdk` backend stays reachable by editing the config by hand) and types a rough **evolving goal** — the one field they fill out. An **init agent**, driven through the chosen backend and confined read-only to the worktree, then rewrites that rough goal into a crisp, well-scoped statement and inspects the repository to propose the single **test command** the Gatekeeper should run each cycle. The user confirms or overrides that command (a blank line accepts the suggestion) and may feed the agent adjustments to refine the goal. The agent returns a structured `{ goal, testCommand }` handoff; the CLI validates it and writes both into the config — the agent never writes the config file itself, so the schema and the rest of the scaffold stay deterministic. For the API-key backend a **model** from a curated preset plus the matching provider's API key (e.g. `DEEPSEEK_API_KEY`, persisted to `<userRepoRoot>/.env` unless already in `process.env`) is collected at backend selection. The detected `setup` block is written alongside the runtime block and the safety / retrospect / metrics defaults. An empty/whitespace goal, unknown backend, or empty API key is rejected before any disk write; an init-agent failure (a runtime error, or output that fails the schema twice) aborts and rolls back. `.evolving/prompts/` is scaffolded with default agent system prompts (existing files are kept — humans evolve them).
10. **Gitignore.** Ensure `.env`, `evolving.log.jsonl`, `.evolving/lock`, `.evolving/runs/`, `.evolving/worktrees/`, and `.evolving/retrospectives/` are in `.gitignore`.
11. **Release lock.** Commit the scaffold on `evolving/<runId>`, release the lock, and print the `runId` and worktree path.

### File Layout

Everything evolving writes lives under `.evolving/`:

```
project/
└── .evolving/
    ├── config.json              # shared across runs: goal, runtime, setup, safety, retrospect, metrics
    ├── prompts/                 # system prompts (human-editable; shared across runs)
    │   ├── scout.md
    │   ├── worker.md
    │   ├── gatekeeper.md
    │   ├── retrospector.md
    │   └── pr-writer.md
    ├── retrospectives/          # Retrospector output, per-run filenames (gitignored)
    │   └── 2026-04-30T14-22-01Z-3f9a1b2c.md
    ├── runs/
    │   └── 3f9a1b2c/            # 8-hex runId from crypto.randomBytes(4)
    │       ├── lock             # PID-keyed runtime lockfile (gitignored)
    │       ├── log.jsonl        # append-only cycle history for this run (gitignored)
    │       ├── label            # optional human-readable alias (gitignored)
    │       ├── last-install     # SHA-256 of marker file at last successful setup (gitignored)
    │       └── violations/      # per-cycle sandbox violation records (gitignored)
    └── worktrees/
        └── 3f9a1b2c/            # this run's git worktree, on branch evolving/3f9a1b2c
```

`.evolving/config.json` and `.evolving/prompts/` are tracked; everything else under `.evolving/` is gitignored.

`.evolving/prompts/` and `.evolving/retrospectives/` are shared across runs; everything keyed by `runId` is owned by one run for its lifetime.

---

## 12. `evolving history` Output

Reads `evolving.log.jsonl` and prints a transparency table followed by a summary footer and sparklines. This is the primary surface for answering "what did the agents do, at what cost, with what effect?"

**Row format (one per cycle):**

```
Cycle  Status   Start                End                  Duration  Tokens  Coverage  Task
-----  -------  -------------------  -------------------  --------  ------  --------  --------------------------------------------
  41   keep     2026-05-19 09:14:02  2026-05-19 09:20:14  6m 12s    48k    78 → 79   Add regression test for empty-input parser
  42   discard  2026-05-19 09:20:14  2026-05-19 09:24:47  4m 33s    32k    79 → 79   Refactor auth middleware for clarity
  43   discard  2026-05-19 09:24:47  2026-05-19 09:25:49  1m 02s     5k    —         (worker phase: runtime_error — ECONNRESET)
  44   idle     2026-05-19 09:25:49  2026-05-19 09:25:57  0m 08s      3k   79        —
```

`Start` and `End` are rendered in the local timezone of the machine running `evolving history` as `YYYY-MM-DD HH:MM:SS` (24-hour). `End` is derived as `timestamp + duration_s` — the log only stores the start `timestamp`.

**Summary footer + sparklines:**

```
20 cycles shown · keeps 9 · discards 10 · idles 1
keep rate 45% · avg duration 5m 21s · cumulative tokens 612k
coverage trend 62 → 79 (+17)

coverage   ▁▂▃▃▄▅▅▆▆▇▇▇
loc        ▇▇▆▆▅▅▄▄▃▃▂▂
lint       ▇▆▆▅▅▄▄▃▃▂▂▁
keep-rate  ▂▁▃▄▄▅▅▆▆▆▇▇
tokens/cy  ▂▃▂▄▃▄▅▅▄▆▅▇
```

One sparkline per configured scalar metric (coverage + anything in `config.metrics`), rendered above the `keep-rate` / `tokens/cy` lines. Each metric's sparkline shows its raw value trend across the window in its own `direction`; the Gatekeeper's weighing logic is not re-computed here.

**Rules:**

- Coverage column shows `before → after` for `keep` and Gatekeeper-path `discard`; just `before` for `idle` and a failure-origin discard that ran a baseline; `—` if no baseline ran (a failure before baseline).
- Tokens are summed across agents per cycle; the detailed breakdown is in the raw log.
- Task column is the Scout's `what` for keep and Gatekeeper-path discards, `—` for idle, and a parenthesized failure summary `(<phase> phase: <code> — <reason>)` for failure-origin discards.
- Sparklines use Unicode block characters; each char covers an equal-sized window of the shown range.
- Default shows the last 50 cycles; `--all` shows everything; `--since <cycle>` filters from a cycle number.
- `--run <runId>` or `--label <name>` selects which run's log to read; with no selector, auto-resolves the single-run case and prints all options when ambiguous.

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

### Shared preamble (orchestrator-injected)

The orchestrator prepends a shared preamble to every agent's system prompt at runtime, so each `.evolving/prompts/*.md` file stays focused on role-specific clauses. The preamble is assembled in code, not editable in the prompt files, and contains:

- **Project goal.** From `.evolving/config.json`. Every agent needs this for framing — Scout to pick the task, Worker to resolve ambiguity in the task, Gatekeeper to weigh "worth it for this project."
- **Cycle orientation.** Current cycle number; relevant history summary per agent (Scout gets the full summarization from §8, Gatekeeper gets the current cycle's baseline + post-work test results, etc.).
- **Autonomy framing.** "You are operating inside evolving's cycle loop. The orchestrator runs you, validates your output against a schema, and moves on. You are fully autonomous; no human will answer questions during your turn."
- **Output schema.** The JSON Schema exported from the role's Zod schema (see §1). Agents follow schemas better when given the grammar directly than when given prose. Each field carries a `description` (sourced from the Zod `.describe()` annotation), so the schema is self-documenting — role prompt files point at it rather than restating the output shape, which keeps the single source of truth in code and avoids hand-maintained skeletons drifting from the schema. The preamble also instructs the agent that its **final** message must be **only** the JSON object — no prose, commentary, or code fences around it (tool calls and reasoning earlier in the turn are expected; it is the last message that must be bare JSON) — since wrapping the final JSON in narration is a common cause of wasted cycles. This applies to every schema-validated role, so it lives here once rather than in each role's prompt file.

The per-agent subsections below describe only what each prompt *file* must contain — role-specific rules that don't belong in the shared preamble. The Retrospector reads the prompt files, not the preamble; the shared preamble is orchestrator-enforced behavior, not human-evolvable DNA.

### `scout.md` must include

- **Scope discipline as a hard rule**: the proposed task must fit a single Worker session (default 9-minute budget). Scout must produce `scopeJustification` — one sentence explaining why. If no small-enough task exists, return `{ kind: "idle", learnings }` instead.
- The anti-overfitting self-check: *"If this exact issue disappeared tomorrow, would the fix still be worthwhile?"* If the answer is no, return `{ kind: "idle", learnings }` rather than proposing the task. The task-vs-idle choice is the gate itself.
- **The binary-success-criteria rule as a hard requirement**, with the examples from §1 and these rejected patterns called out explicitly: "improve X", "make Y more robust", "refactor Z for clarity".
- **Verification cost is part of scope.** The Worker runs under the per-cycle token ceiling (`safety.maxTokensPerCycle`, §10). A `successCriteria` whose only proof is a full-suite run is both a sign the task is too broad and a budget hazard; the Scout should prefer criteria verifiable by a scoped command (one file, one directory, one targeted check).

### `worker.md` must include

- Execute the task — do not freelance beyond its intent.
- **Pre-write reasoning preamble.** Before any edit: list the files you will touch, and search for callers of any symbol you plan to rename, delete, or change the signature of. Only then write.
- **When uncertain between two paths, pick one and document the choice in `notes`.** The Gatekeeper judges the outcome — not the deliberation.
- Tests run during the Worker phase are for self-correction only; the orchestrator's post-work run is authoritative.
- Must produce exactly one commit (an empty commit with an explanation is allowed when the task turns out to be already satisfied). The commit must capture every file the Worker touched — the orchestrator asserts a clean worktree post-commit (§6) and fails the cycle (a `runtime_error` discard) if a new or modified file is left uncommitted, since `git commit -am` / `git add -u` silently drop new files and would otherwise ship a commit whose tests only pass against the on-disk worktree.
- If the cycle adds or changes feature code *and* removes test assertions, the `notes` field must explicitly justify the test edits — the Gatekeeper will treat silent test-weakening as grounds for discard.
- **Scoped iteration, full suite as a final check.** The Worker iterates with test runs scoped to the files its change affects, and may run the full suite once before committing to catch tests its change legitimately affects elsewhere. The hazard is re-running the *whole* suite repeatedly mid-iteration (its output is replayed in context each turn) — the dominant token-budget risk. The orchestrator judges the cycle by re-running `testing.command` (§6), so a full local run that passes all tests but trips a coverage/lint threshold is not something the Worker must act on.

### `gatekeeper.md` must include

- **Three-stage evaluation, in this order:**
  1. **Criterion check.** Is `successCriteria` actually binary and testable — can you point to a specific test result, command output, or file state that makes it pass or fail? If not, discard with `reason: "non-binary success criterion: <brief explanation>"` and stop.
  2. **Test-integrity check** (from [decisions/002](./decisions/002-diff-classifier.md)). If the `DiffStats` input shows `assertionsRemoved > 0` or `testsDeleted > 0` alongside `codeLinesAdded > 0`, the change is suspect. Discard with `reason: "test-weakening with feature change"` unless the Worker's `notes` contain an explicit, defensible justification.
  3. **Diff evaluation.** Assume the change is bad until proven otherwise. Check for regressions by comparing post-work test results to baseline. Treat equal functionality with less complexity as a `keep` (set `simplification: true`), not a no-op.
- **Magnitude-vs-complexity trade-offs (concrete guidance for stage 3).** A passing criterion is necessary but not sufficient — the Gatekeeper also weighs the *cost* of the keep. Reference patterns:
  - ✅ **Clean keep.** Criterion passes; diff is ~10–40 lines confined to `task.where`; no directional scalars regress; no assertions removed → `keep`, `simplification: false`.
  - ✅ **Simplification keep.** Criterion unchanged or trivially restated; diff removes more lines than it adds; all tests stay green → `keep`, `simplification: true`. A zero-behavior-change cycle that deletes dead code is a win, not a no-op.
  - ❌ **Over-engineering discard.** Criterion passes but the diff is 150+ lines of branching or helper indirection for a task the Scout sized for one Worker session, and a cleaner 20-line approach was plausible → `discard` with reason referencing over-engineering.
  - ❌ **Scope-creep discard.** Criterion passes but the diff touches files unrelated to `task.where` without justification in the Worker's `notes` → `discard` with reason `scope creep`; the Worker exceeded the task's intent.
  - ❌ **Marginal-win-with-cost discard.** Criterion passes narrowly (e.g., a single new assertion) while two or more directional scalars regress (e.g., `lint: +6`, `type_errors: +2`) → lean `discard`. The cost of the keep exceeds its value; a cleaner implementation probably exists.
- **Scalar metrics are supporting evidence, not a hard gate** (from [decisions/005](./decisions/005-scalar-metrics.md)). The `scalarStats` input reports baseline/post-work values, an optional `direction`, and an `improved` flag per metric. Only metrics with a declared `direction` are weighed — a regression on a directional scalar raises suspicion weight against a keep but does not by itself force a discard. Scalars are noisy (Lighthouse ±5 pts, benchmark jitter) and the binary success criterion plus test integrity remain the primary gate. When multiple directional scalars regress alongside a marginal success-criterion pass, lean toward discard. When directional scalars improve alongside equal functionality, lean toward keep and set `simplification: true`. **Observational metrics** (no declared direction, e.g. LOC) are informational only — do not weigh their delta, since their expected direction depends on whether the task was a feature add, a refactor, or a simplification. `null` endpoints (metric failed or skipped this cycle) are treated as unchanged.
- **Always populate `learnings`.** Required field (see [decisions/003](./decisions/003-unified-learnings-field.md)). One to two sentences, written for the *next cycle's Scout*. On keep: what worked and where else it might apply. On discard: what was attempted, why it failed, and what a different approach might look like. Examples: "Renaming `parseConfig` broke three unrelated callers — any rename here needs a repo-wide search first." / "Route-level auth guard 401'd `/public` — guard must be scoped to `/app`." / "Simplified `formatDate` by deleting redundant branch — same pattern likely applies to `formatTime`."
- Never sees the Worker's self-assessment beyond the `notes` field; does not see any commentary the Worker produced during its turn.

### `retrospector.md` must include

- Input: last N cycle log entries and the current contents of the three in-pipeline prompt files (`scout.md`, `worker.md`, `gatekeeper.md`).
- Cluster patterns across discards and idles, grouping on the discard `code`. Pay special attention to recurring discard reasons — `non-binary success criterion` signals the Scout prompt needs revision; `test-weakening with feature change` signals the Worker prompt needs a sharper test-integrity clause; repeated `code: "timed_out"` or `code: "token_budget_exhausted"` signals Scout is under-scoping.
- Propose prompt edits as unified diffs against the current files, with rationale tied to specific cycles.
- Must never write files — return `RetrospectorOutput`; the orchestrator renders the artifact.

### `pr-writer.md` must include

- Off-pipeline framing: never runs during a cycle; invoked only by `evolving pr`.
- Input description: project goal, list of commits (hash + subject + Worker notes), and a diff-stat block.
- Output contract: `{ "title": "...", "body": "..." }` where `title` is ≤140 characters, imperative mood, and `body` is Markdown with three sections in order: a one-paragraph summary, `## Commits` (one bullet per commit), and `## Test plan` (short reviewer checklist).
- Anti-hallucination clause: must not claim facts that are not derivable from the commits, Worker notes, or files actually read.
- No file writes, no git operations — return structured output only.

### `conflict-resolver.md` must include

- Off-pipeline framing: invoked only by `evolving pr`'s rebase step (§15) when `git rebase origin/<base>` halts on conflicts. Reuses the Worker role's sandbox / toolset; never runs during a cycle.
- Hard "no git" clause: the agent must not run `git add`, `git commit`, `git rebase --continue`, `git rebase --abort`, `git reset`, or any other git command. The orchestrator owns staging and continuing; an agent that touches git state corrupts the rebase.
- Scope clause: edits are confined to the files the orchestrator lists in the user message. No "while you're here" refactors.
- Completeness clause: every conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) must be gone when the agent finishes. The orchestrator greps for the start and end tokens (`<<<<<<<` / `>>>>>>>`) at line start in each listed file; any survivor aborts the PR. The middle `=======` is intentionally not scanned (it appears in legitimate Markdown), but a real conflict block always has start + end markers too, so a missing-middle-only failure mode is not reachable.
- Free-form text output (no JSON, no schema). The orchestrator verifies effects by reading the filesystem, not by parsing the response.

### On evolving the defaults

Humans may freely edit any prompt. The Retrospector, however, should flag any suggested edit that would remove or weaken one of the required clauses above — those clauses exist so the orchestrator's assumptions hold. The human is still free to accept such an edit; the flag just ensures the choice is conscious.

---

## 15. `evolving pr` Flow

Invoked manually after a run has accumulated kept commits. Never called by the orchestrator; never runs during a cycle.

```
evolving pr [--run <id>] [--label <name>] [--base <branch>] [--dry-run]
```

**Flags:**
- `--run <id>` — select a run by 8-hex runId.
- `--label <name>` — select a run by user-assigned label.
- `--base <branch>` — the target branch the PR is against. Default `main`.
- `--dry-run` — print the drafted title/body and the prospective `gh pr create` argv; exit without pushing or creating the PR.

**Procedure:**

1. Resolve the run via `resolveRun({ userRepoRoot, runId, label })` — same auto-resolution and ambiguity handling as `evolving retrospect` and `evolving merge`.
2. Load `.evolving/config.json` for the project goal and runtime config.
3. **Pre-rebase commit enumeration.** `git log --reverse --pretty=%h %s <base>..<branch>` in the worktree. Empty result → `no-commits` exit. The short hashes returned here are captured for positional remapping after rebase rewrites the history (step 7).
4. If not `--dry-run`, verify `gh` is on PATH. Missing `gh` → `gh-missing` exit before mutating the worktree or spending agent tokens.
5. Load role prompts from `.evolving/prompts/`, falling back to bundled defaults on ENOENT. Includes `conflict-resolver.md` for step 6's resolution loop.
6. **Refresh base + rebase.** Run `git fetch origin <base>` (failure → `fetch-failed` exit) and then `git rebase origin/<base>` in the worktree.
   - **Clean rebase** → continue to step 7.
   - **Conflict** → enter the resolution loop, capped at ten iterations:
     a. List the conflict files via `git diff --name-only --diff-filter=U`.
     b. Invoke a one-shot conflict-resolver agent through `runtime.run(...)` directly (bypassing the schema-validating `runAgent` wrapper) with `role: "worker"` so it inherits the Worker's sandbox / toolset (Bash + Edit + Write inside the worktree) and a dedicated system prompt (`CONFLICT_RESOLVER_PROMPT_DEFAULT`, or the on-disk override) that forbids running git and confines edits to the listed files. Reusing the Worker sandbox keeps per-adapter configuration unchanged; the discipline lives in the prompt. See [ADR 025](./decisions/025-rebase-and-conflict-resolution-in-pr.md).
     c. Verify the agent erased the conflict markers: read each listed file and scan for `^<<<<<<<` / `^>>>>>>>` at column zero. Residual markers, an `agent-failed` status, or a SIGINT abort all run `git rebase --abort` and exit `rebase-failed` (or `aborted` for SIGINT) — the worktree is restored to its pre-rebase state.
     d. `git add <files>` then loop back to (b) via `git rebase --continue`; the next halt (if any) is handled identically.
     e. Iteration cap exceeded → `git rebase --abort`, `rebase-failed` exit.
7. **Post-rebase commit enumeration.** `git log --reverse --pretty=%h %s <base>..<branch>` again — rebase rewrote the commit hashes, so the agent and `gh pr create` see the new list. Empty result (every run commit was already in `origin/<base>`) → `no-commits` exit. When the post-rebase count matches the pre-rebase count (the common case), each keep-log entry is mapped positionally onto the new short hash so the agent's input retains its `task`, `description`, and `learnings` enrichment. Counts diverge only when a commit was elided as already-applied upstream; in that case the keep enrichment is skipped rather than risk mis-attribution.
8. Fetch a diff-stat block via `git diff --stat <base>..<branch>` for the agent's context. Failure is non-fatal — the agent receives an empty block.
9. Synthesize the agent input: project goal + decorated commit list (post-rebase hashes + worker notes from step 7) + diff-stat block.
10. Invoke `runPrWriter` with the synthesized input. SIGINT during this step (or step 6's resolver) is **single-stage abort** — PR generation is a one-shot off-pipeline action with no cycle checkpoint to wind down, so the two-stage protocol from `evolving run` (§9) does not apply. First Ctrl+C aborts the in-flight agent immediately; the signal plumbing tears the child down so no orphan process is left behind, and an abort that lands mid-rebase triggers `git rebase --abort` before returning. Two heartbeat handles emit `· still working (Ns elapsed, Ms silent)` past an idle threshold and again every poll tick thereafter: one wraps the entire step-6 rebase loop (so the cue keeps firing across the conflict-resolver agent *and* the intervening `git rebase --continue` / `git add` operations between iterations) and one wraps the step-10 pr-writer agent call. "Idle" is measured against the last *visible* activity event (whitespace-only text deltas and parser-dropped block types from the runtime don't count) so a long text-generation phase doesn't look like a freeze, and stretches with no activity at all (e.g. a slow `git rebase --continue`) trip the cue on schedule.
11. Validate `PrWriterOutput` against schema. Malformed output = one retry per §2; second failure → `agent-failed` exit, no PR created.
12. If `--dry-run`: print the drafted title, body, and the prospective `gh pr create` argv, then exit `ok-dry-run`. Note that `--dry-run` still performs the fetch + rebase from step 6 — the rebased state is what determines the PR's content, and previewing a stale-base draft would defeat the purpose. Only the network-touching push and `gh` call are skipped.
13. Push the branch: `git push --force-with-lease -u origin <branch>`. `--force-with-lease` is required whenever the branch was previously pushed because step 6 rewrote the commit hashes; the leased form still refuses to overwrite remote work the local clone has never observed. Failure → `push-failed` exit.
14. Invoke `gh pr create --base <base> --head <branch> --title <title> --body <body>` outside the per-run sandbox (this is a user-invoked command; `gh` needs network + filesystem access to `~/.config/gh/`). Non-zero exit → `gh-failed` exit with the exit code and stderr. See [ADR 024](./decisions/024-gh-cli-for-pr-creation.md) for the rationale behind using `gh` rather than the GitHub REST API directly.
15. Print the PR URL to stdout. Exit `ok`.

**Exit kinds:** `ok` · `ok-dry-run` · `run-not-found` · `run-ambiguous` · `config-error` · `no-commits` · `fetch-failed` · `rebase-failed` · `gh-missing` · `push-failed` · `gh-failed` · `agent-failed` · `aborted`.

**Security.** The pr-writer agent runs read-only against the worktree (same scope as the Scout / Gatekeeper) and its body is forwarded verbatim to `gh pr create`, which posts it publicly. The role's sandbox layers two complementary denies — `sandbox.filesystem.denyRead` (kernel-level) and `permissions.deny: ["Read(<glob>)"]` (Claude Code permission gate) — over the worktree's `.env` / `.env.*`, `*.pem`, `*.key`, `.git/config`, `.git/credentials`, `secrets/`, `.aws/`, and `.ssh/` paths so credential material cannot be surfaced into the agent's context. The default `pr-writer.md` prompt also instructs the agent never to embed file contents from those paths in the body. Users posting against a public repo should still review the drafted body before submitting; `--dry-run` prints the draft without pushing or invoking `gh`.
