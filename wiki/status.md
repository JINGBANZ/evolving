# Status

> Snapshot of what is built right now. Edited in place at the close of every chunk per [`CLAUDE.md`](./CLAUDE.md) → "Chunk completion checklist". A file-pointer claim either resolves to a real file in `src/` or this page is wrong.

This page is the entry point for picking up the project mid-stream. Read [`index.md`](./index.md) first, then this, then the relevant core page (`architecture.md`, `specification.md`, `runtime.md`).

---

## Built

Each item lists `file → spec section / ADR` so a fresh reader can verify by opening the file and confirming the contract.

### Schemas (Zod v4 + JSON Schema export per module)

- `src/schema/test-result.ts` → [spec §4](./specification.md#4-test-result-interface)
- `src/schema/config.ts` → [spec §10](./specification.md#10-configuration-schema)
- `src/schema/log-entry.ts` (`CycleEntry` discriminated union, `DiffStats`, `ScalarStats`, `TestSnapshot`, `CrashReason`, `ViolationSummary`; optional per-source `confusions` bucket on every entry; optional `violations` on every entry) → [spec §5](./specification.md#5-log-entry-schema), [ADR 003](./decisions/003-unified-learnings-field.md), [ADR 005](./decisions/005-scalar-metrics.md), [ADR 014](./decisions/014-typed-crash-reason.md)
- `src/schema/agent-output.ts` (`ScoutOutput` discriminated union, `WorkerOutput`, `GatekeeperOutput`, `RetrospectorOutput`; optional `confusions: string[]` on Scout/Worker/Gatekeeper) → [spec §1](./specification.md#1-agent-output-schemas)
- `src/schema/index.ts` (barrel re-exports)

Every schema module exports the Zod schema, the inferred TS type, and a `*JsonSchema` produced by `z.toJSONSchema()` for prompt injection.

### Diff classifier

- `src/diff-classifier/index.ts` (`classifyDiff(GitDiffSummary, patterns) → DiffStats`, plus the `GitDiffSummary` shape) → [ADR 002](./decisions/002-diff-classifier.md)
- `src/diff-classifier/is-test-file.ts` (picomatch wrapper)
- `src/diff-classifier/assertion-regexes.ts` (TS/JS/Python registry)
- `src/diff-classifier/count-assertions.ts`

Pure — no I/O, no git. Consumes a plain-object `GitDiffSummary` from the git helper.

### Git helper

- `src/git/diff-summary.ts` (`getGitDiffSummary({ cwd, ref, testFilePatterns }) → GitDiffSummary`) — shells out to `git diff --numstat -M` (file list + line counts) and `git diff --diff-filter=D --name-only -M` (deleted-paths set), then runs `git diff -- <path>` per **test file only** for content extraction. Content diffs populated only for test files (efficiency contract — see [ADR 002](./decisions/002-diff-classifier.md)).

### Tool layer (partial)

- `src/tool/types.ts` (`Tool`, `ToolResult`, `ToolContext`, `applyHardBackstop`, `DEFAULT_MAX_RESULT_SIZE_CHARS`) → [spec §3 tool layer contract](./specification.md#tool-layer-contract)
- `src/tool/head-limit.ts` (`applyHeadLimit` — head-limit + `wasTruncated` flag) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/truncate-command-output.ts` (`truncateCommandOutput` — head + marker + spill) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/path-scope.ts` (`resolveInsideCwd` — lexical + symlink-aware cwd-scope check; layer-1 invariant from spec §10) → [spec §10 enforcement model](./specification.md#enforcement-model), [ADR 010](./decisions/010-symlink-aware-path-scope.md)
- `src/tool/mutation-policy.ts` (`checkMutationPath(inputPath, cwd)` — shared write/delete validator: cwd-scope + `.git/` layer-1 block) → [spec §10 enforcement model](./specification.md#enforcement-model)
- `src/tool/read-file.ts` (`readFile` — line-based pagination, cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/list-files.ts` (`listFiles` — single-level head-limited directory listing, cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/run-command.ts` (`createRunCommand` factory — thin adapter over `SandboxManager.spawn`; closure over per-cycle sandbox + timeout; head+marker+spill output truncation) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/search-files.ts` (`searchFiles` — ripgrep wrapper; head-limited matches with `wasTruncated`; cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/write-file.ts` (`createWriteFile()` parameterless factory — runs through `checkMutationPath`, creates parent dirs, returns byte count) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent)
- `src/tool/delete-file.ts` (`createDeleteFile()` parameterless factory — same path checks as write; unconditionally constructed for the Worker) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent)
- `src/tool/read-log.ts` (`createReadLog` factory — Retrospector-only; `limit` clamped to `maxWindowSize` inside the tool; status filter; most-recent-first; malformed lines skipped with a count) → [spec §3 readLog](./specification.md#readlog-retrospector-only)
- `src/tool/scoped-read-file.ts` (`createScopedReadFile` factory — same pagination as `readFile` but rejects paths outside a caller-supplied glob set; delegates to `readPaginated` exported from `read-file.ts` so the two share one body) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent)

### Per-role toolset assembly

- `src/agent-runtime/toolset.ts` (`buildToolset(role, config, paths, sandbox) → Tool[]`; `defaultRetrospectorGlobs() → string[]`) returns the exact palette per role from spec §3 — Scout/Gatekeeper read-only; Worker is unconditionally `[readFile, searchFiles, listFiles, runCommand, writeFile, deleteFile]`; Retrospector gets `readLog` + a scoped `readFile` for the run-independent `.evolving/prompts/*.md` glob. The Worker's `runCommand` routes through `sandbox.spawn` — the sandbox is required, no legacy fallback.

### Persistence

- `src/persistence/config-loader.ts` (`loadConfig(path) → Config`; `ConfigError` with the offending path attached) — reads `evolving.config.json`, validates via the Zod schema, surfaces field-level errors. Fail-fast: a malformed config aborts the run rather than silently using defaults.
- `src/persistence/run-paths.ts` (`resolveRunPaths(userRepoRoot, runId) → RunPaths`) — pure path math for the per-run file layout in [spec §11](./specification.md#11-file-layout). Resolves `<userRepoRoot>/.evolving/runs/<runId>/{lock,log.jsonl,label,last-install,violations/}` and the sibling `.evolving/worktrees/<runId>/`. No I/O.
- `src/persistence/run-registry.ts` (`listRuns`, `findRunByLabel`, `resolveRun({ runId?, label? }) → ResolveResult`; `RunRecord = { runId, label?, runDir }`) — filesystem-driven run discovery: there is no JSON registry, runs are enumerated from `.evolving/runs/`. `resolveRun` auto-resolves the single-run case, returns `kind: "ambiguous"` when multiple runs exist with no selector, and rejects `runId + label` together. Per [spec §5.3](./specification.md#53-cli-resolution).
- `src/persistence/log-writer.ts` (`appendCycleEntry(logPath, entry)`) — Zod-validates the entry, mkdir-p's the parent, appends one JSONL line. The writer side of the read pair with `src/tool/read-log.ts`.

### History summarization

- `src/agent-runtime/history.ts` (`summarizeHistory(entries, opts) → string`) — pure renderer for the Scout's prompt context per spec §8: last `recentCount` (default 20) entries in full with their `learnings`, older entries compressed to status counts + kept-titles + double-discards + a "things to remember" list. Char-based token estimation; over-budget trims older summary first, preserving the remembrance list as the highest signal-per-token chunk.

### Crash-learnings synthesizer

- `src/agent-runtime/crash-learnings.ts` (`synthesizeCrashLearnings(phase, cause) → { reason, learnings }`; `CrashCause` discriminated union) — pure, deterministic classifier per spec §6 + [ADR 014](./decisions/014-typed-crash-reason.md). Returns both the machine-readable `crashReason` enum and the one-sentence `learnings` for the next Scout. Templates cover all 8 phases (`preflight`, `setup`, `baseline`, `scout`, `worker`, `test`, `diff-classifier`, `gatekeeper`). Dispatch is keyed strictly on `(phase, cause.kind)` — no string sniffing anywhere. The orchestrator constructs a `CrashCause` at every throw site and writes both fields onto the crash log entry — agents can't, since the agent didn't finish.

### Lockfile primitives

- `src/persistence/lockfile.ts` (`acquireLock`, `releaseLock`, `readLock`, `isPidAlive`, `LockHeldError`) — atomic create via `O_CREAT|O_EXCL` (`flag: "wx"`), PID liveness probe via signal 0, stale-lock replacement with a one-line warning the caller surfaces, idempotent release. Per spec §9. Signal handlers (SIGINT/SIGTERM → release + git reset) live in the orchestrator, not here.

### Scalar metrics runner

- `src/orchestrator/metrics-runner.ts` (`runMetrics(opts) → MetricSnapshot`; `mergeScalarStats(baseline, postWork, metrics) → ScalarStats`) — spawns each configured metric command through the per-cycle `SandboxManager` at baseline + post-work, parses numeric stdout, records `null` on failure, non-numeric output, timeout, or skip via `sampleEveryNCycles`. Optional `onResult` callback fires once per metric per sample with a `MetricFailureReason` (`"skipped" | "timeout" | "non-zero-exit" | "empty-output" | "non-numeric-output"`) so the orchestrator can surface misconfigurations on stdout — the wire shape stays `number | null` per spec §10. Merge step computes the `improved` flag from the configured `direction`; observational metrics (no direction) get `improved: null` per spec §5.

### Built-in metrics

- `src/orchestrator/builtin-metrics.ts` (`runBuiltinLoc(opts) → LocResult`) — orchestrator-side LOC computation per spec §10. Tries `tokei --output json` first, falls back to `cloc --json .` if tokei is missing, exits non-zero, or produces unusable output. `LocResult` discriminates "neither tool on PATH" (`source: null`) from "tool ran but result was unusable" (`source: "tokei"|"cloc"`, `value: null`) so the orchestrator can log the "brew install tokei" hint at most once per run. Built-in metrics run through the orchestrator directly per [ADR 012](./decisions/012-no-compound-metric-commands.md) — no user command is involved.

### Authoritative test runner

- `src/orchestrator/test-runner.ts` (`runTests(opts) → TestResult`; `parseTestOutput(raw, success)`) — orchestrator-owned test execution per spec §4. Spawns through the per-cycle `SandboxManager`, the same isolation gate `runCommand` and `runMetrics` use. Captures combined stdout/stderr; parses passed/failed/skipped/coverage best-effort across bun, jest, vitest, and istanbul-style outputs; falls back to 0 + the verbatim `raw` field when patterns don't match. `success` is driven by exit code — the single non-fuzzy signal we always have. The Worker may run tests during its phase for self-correction, but the Gatekeeper sees only `runTests`'s output.

### Cycle loop

- `src/orchestrator/run-cycle.ts` (`runCycle(deps) → CycleEntry`; exported helpers `snapshotViolationBaseline`, `resolveViolations`) — wires every primitive per spec §6. Captures the git checkpoint, runs baseline tests + scalar metrics + built-in LOC, injects the coverage-gating constraint into the Scout's input when below threshold, runs Scout → Worker → post-work tests + metrics → diff classifier → Gatekeeper, and resolves into one of `keep`/`discard`/`crash`/`idle`. Discard and crash branches reset to the checkpoint via `git reset --hard` (untracked files survive — see `git/checkpoint.ts`). Cumulative `safety.maxTokensPerCycle` enforcement runs after each agent phase. Receives a per-run `SandboxManager` from the CLI (built via `buildSandboxProfile` + `createSandboxManager` against the run's `RunPaths`) and threads it through `RunAgentBase.sandbox`, `runTests`, and `runMetrics` so every spawned process — Worker's `runCommand`, the authoritative test run, and metric commands — share the same OS-level isolation. Snapshots ASRT's violation-store delta at every return path: writes the raw events to `<runDir>/violations/<cycle>.jsonl` and pipes them through `parseAsrtEvent` + `summarizeViolations` (`src/sandbox/violations.ts`) to populate the `CycleEntry.violations` `ViolationSummary` field (spec §5 / §11) — the credential-root collapse and `~/<rel>` rewriting rules live in `violations.ts`, never duplicated here. The function is pure-ish: it returns the assembled `CycleEntry` and does no log-writing or signal handling — those are caller (CLI) concerns. Built-in LOC is packed into `metrics.loc` as an observational scalar (no direction); the entry is omitted entirely when neither tokei nor cloc is on PATH.

### CLI commands (`init`, `run`)

- `src/persistence/load-history.ts` (`loadHistory(logPath) → { entries, malformedSkipped }`) — reader counterpart to `appendCycleEntry`. Loads every well-formed `CycleEntry` from `evolving.log.jsonl`; missing file is the first-run case (returns empty); malformed JSON / Zod-invalid lines are counted but never abort the load.
- `src/cli/init.ts` (`initCommand(opts, io) → InitCommandExit`; `defaultPrompts` test seam; `InitPrompts` interface; `BACKEND_INIT` registry) — interactive `evolving init` per [spec §11](./specification.md#11-init-phase-details). Provisions a fresh per-run worktree: sandbox preflight (rejects Windows-native and missing `bwrap`/`sandbox-exec`) → reftable refusal → 8-hex `runId` from `crypto.randomBytes(4)` (collision-retry up to 8 times) → atomic lock acquire → `git worktree add -B evolving/<runId>` (loose ref pre-created, `gc.auto = 0`) → `detectSetup(worktreeRoot)` → setup command spawned through ASRT (defense in depth) → SHA-256 stamp of the marker file written to `<runDir>/last-install` → interactive prompts for goal/backend/model/API key → config + prompts scaffold → `.gitignore` block ensured → release lock. Each mutating step records a rollback step keyed by a structured `RollbackKind` tag (`rmRunDir | releaseLock | removeWorktree`) so success-path removal is by tag rather than label-substring match; on failure the steps walk back in reverse so a partial init leaves no state behind. Backend dispatch is registry-keyed; adding a new backend = add a schema variant + add a `BACKEND_INIT` entry (the `BackendInitMap` mapped type makes the second step a compile-time obligation). Empty goal / unknown backend / empty backend-specific input → `input-error` exit before any disk write. Default prompter wraps `node:readline/promises`; the readline is torn down via `dispose()` inside a `try/finally` around `collectAnswers`, with an `AbortController` tied to the readline's `close` event so EOF on stdin rejects rather than hangs. Test seams: `prompts`, `preflightDeps`, `runSetup`, `randomRunId`, `platform`.
- `src/cli/setup-detect.ts` (`detectSetup(worktreeRoot) → SetupDetection`; `Setup` re-export) — pure synchronous setup-command auto-detector consumed by `init`. Precedence: `package.json#packageManager` (`"bun@…"` / `"pnpm@…"` / `"yarn@…"` / `"npm@…"`) wins → otherwise the first matching lockfile / marker among bun, pnpm, yarn, npm, poetry, uv, pipenv, pip, ruby, go, rust selects the ecosystem and its install command (`bun install --frozen-lockfile`, `npm ci`, `pipenv install`, `cargo fetch`, etc.). JS lockfiles (bun/pnpm/yarn/npm) collapse into one family — a `bun.lock` next to a `package-lock.json` resolves cleanly to bun. Rust resolves from `Cargo.lock` when present, otherwise falls back to `Cargo.toml` so library crates without a committed lockfile are still detected (spec §3.1). Multiple unrelated ecosystems (e.g. bun + poetry) return `multiEcosystem` and a null setup so the caller fails-closed. No filesystem recursion; only the worktree root is inspected.
- `src/cli/run.ts` (`runCommand(opts, io) → RunCommandExit`) — outer loop the CLI invokes. Resolves `--run`/`--label` against the filesystem-driven run registry; auto-resolves a single existing run when no selector is passed; ambiguous → `run-ambiguous` exit listing every runId. Pre-flights branch + clean tree against the resolved run's worktree, loads config, acquires the per-run lockfile, installs SIGINT/SIGTERM handlers (scrub bare-repo plants → reset cycle-checkpoint → release lock), builds a per-run `SandboxManager` from `buildSandboxProfile({ userRepoRoot, worktreeRoot, runId, network, envPassthrough })`, then drives `runCycle` repeatedly inside the worktree. Reloads history between cycles, persists each `CycleEntry` via `appendCycleEntry`, and enforces `safety.maxCyclesWithoutProgress` + `safety.maxTotalTokens` between cycles. Calls `scrubBareRepoPlants` before every orchestrator-side git invocation outside `runCycle` (the pre-flight `verifyOnBranch`/`isCleanWorkingTree`, the per-iteration `getCurrentCommitHash`, and the signal-handler reset) per spec §6 (S-R3-3) — the cycle's own preflight scrub fires inside `runCycle`. Discriminated `RunCommandExit` returns one of `ok | stopped | lock-held | branch-error | dirty-tree | config-error | run-not-found | run-ambiguous`. Test seams: `runtimeFactory`, `installSignalHandlers`, `sandboxFactory`, `print`.
- `src/cli/render-history.ts` (`renderHistory(entries, opts) → string`) — pure renderer for [spec §12](./specification.md#12-evolving-history-output). Produces the transparency table (`Cycle  Status  Duration  Tokens  Coverage  Task`), summary footer (counts, keep rate, avg duration, cumulative tokens, coverage trend), and one sparkline per coverage / configured scalar metric / `keep-rate` / `tokens/cy`. When at least one entry in the rendered window has `violations` populated, an extra Violations column is inserted between Coverage and Task showing `<total>: <top denied path>`. Sparklines use the eight Unicode block characters with a fixed 24-cell width — bucketed when `entries.length > 24`, one cell per cycle otherwise. `--all` overrides the default 50-cycle window; `--since N` filters to `cycle ≥ N`.
- `src/cli/history.ts` (`historyCommand(opts, io) → HistoryCommandExit`) — read-only command. Resolves `--run`/`--label` to the run's `log.jsonl`, auto-resolves a single existing run, calls `loadHistory`, surfaces the malformed-line count if any, and prints the renderer's output. Discriminated exit: `ok | run-not-found | run-ambiguous`. No git, lockfile, or config involvement — independent of the rest of the orchestrator.
- `src/cli/render-retrospective.ts` (`renderRetrospective({ output, meta }) → string`) — pure markdown renderer for [spec §13](./specification.md#13-evolving-retrospect-flow). Produces the artifact body: header (timestamp, window size, cycle range, status counts), `## Observed Patterns` numbered list with cited cycles, `## Suggested Prompt Edits` grouped by `promptFile` so two suggestions for the same file share one heading, each suggestion rendered as `**Rationale:** …` plus a fenced ```diff code block.
- `src/cli/retrospect.ts` (`retrospectCommand(opts, io) → RetrospectCommandExit`) — off-pipeline Retrospector flow. Resolves `--run`/`--label` to the run's `log.jsonl` + shared `.evolving/prompts/`, loads config + history (last `config.retrospect.windowSize` cycles), reads the three in-pipeline prompt files verbatim, composes an input bundling the log window + prompts, and invokes `runRetrospector`. On `kind: "ok"` the renderer's output is written to `.evolving/retrospectives/<ISO-timestamp>-<runId>.md` (the runId suffix prevents per-run artifacts from colliding in the shared directory); on `schema-failed`/`runtime-failed` the artifact is **not** written (spec §13 step 4) and a `kind: "agent-error"` exit is returned. Discriminated exit: `ok | config-error | agent-error | run-not-found | run-ambiguous`. Test seams: `runtimeFactory`, `now`.
- `src/cli/merge.ts` (`mergeCommand(opts, io) → MergeCommandExit`; `defaultConfirm`) — interactive merge of `evolving/<runId>` into the user's main branch (architecture §9). Resolves `--run`/`--label` to a per-run source branch; auto-resolves a single existing run. Pre-flights: source/target branches exist, HEAD is not detached, working tree is clean. Prints a summary (commits-to-merge oneline log + `--shortstat`, including the runId and label when present), prompts for confirmation, then `git checkout <target>` + `git merge --no-edit <source>`. A failing `git merge` is probed via `git ls-files -u` so the user-visible message discriminates a real conflict from an unrelated failure (hook rejection, signing). Discriminated `MergeCommandExit` returns one of `ok | aborted | branch-error | dirty-tree | merge-failed { unmergedPaths } | run-not-found | run-ambiguous`. Test seam: `confirm`.
- `src/cli/list.ts` (`listCommand(opts, io) → ListCommandExit`; `renderRunsList(records) → string`) — `evolving list`. Enumerates runs via `listRuns`, classifies each run's lock as `live (PID N)` / `stale` / `none` (`readLock` + `isPidAlive`), looks up worktree presence via `listEvolvingWorktrees`, and auto-cleans orphan run dirs (no live lock + no registered worktree) with a `console.error` notice. Surviving runs print through the pure `renderRunsList` table renderer (RunId, Label, Lock, Branch HEAD, Last cycle, Violations); empty result prints a one-line guidance message.
- `src/cli/uninstall.ts` (`uninstallCommand(opts, io) → UninstallCommandExit`) — `evolving uninstall`. Resolves `--run`/`--label` (auto-resolves the single-run case via `resolveRun`), refuses on a live lock, otherwise calls `removeWorktree` (which idempotently runs `git worktree remove --force`, `git branch -D evolving/<runId>`, and recursive `rm`) and removes the run state dir. Discriminated exit: `ok | lock-held | run-not-found | run-ambiguous`. Re-invocation against an already-removed run returns `run-not-found` (idempotent at the script level).
- `src/cli/label.ts` (`labelCommand(opts, io) → LabelCommandExit`) — `evolving label <runId> <name>`. Trims `<name>`; an empty result clears the label file. Rejects `\n`/`\r` in the trimmed value to preserve the single-line file format. Enforces uniqueness across runs (self-overwrite allowed). Discriminated exit: `ok | run-not-found | label-conflict | invalid-label`.
- `src/cli/sandbox-violations.ts` (`sandboxViolationsCommand(opts, io) → SandboxViolationsExit`; `renderViolations(records) → string`) — `evolving sandbox-violations`. Resolves `--run`/`--label`, scans `<runDir>/violations/<cycle>.jsonl`, applies `--cycle` and `--since` filters (AND-ed), sorts by cycle then timestamp, and renders a `Cycle | Timestamp | Command | Deny line` table. Missing dir or empty result prints `no violations recorded.` and exits 0; malformed JSON lines are counted and a one-line warning is surfaced. Forward-compatible record shape: tolerates extra fields the orchestrator-side writer may add later.
- `src/cli.ts` — entry point. Dispatches `init`, `run` (`--run`/`--label`/`--once`), `history` (`--run`/`--label`/`--all`/`--since`), `retrospect` (`--run`/`--label`), `merge` (`--run`/`--label`/`--into`), `list`, `uninstall` (`--run`/`--label`), `label <runId> <name>` (positional), and `sandbox-violations` (`--run`/`--label`/`--cycle`/`--since`). Verifies `cwd` is inside a git work tree before invoking any command; surfaces friendly errors for unknown subcommands and links to the repo for design docs. `--help`/`-h` prints command summaries; `--version`/`-v` prints the package version.

### Git plumbing primitives

- `src/git/run-git.ts` (`runGit(cwd, args) → Promise<string>`; `GitError` with `args` + `exitCode`) — shared subprocess helper. `--no-optional-locks` keeps these calls from deadlocking with concurrent user-side git operations.
- `src/git/checkpoint.ts` (`getCurrentCommitHash`, `resetToCommit`) — captures HEAD at cycle start; `resetToCommit` runs `git reset --hard <hash>` and **deliberately does not** call `git clean -fd`, so untracked user files survive a discard/crash per spec §6.
- `src/git/branch.ts` (`getCurrentBranch`, `verifyOnBranch`, `isCleanWorkingTree`, `BranchSafetyError`) — branch-safety guards for the orchestrator. `verifyOnBranch` is a sharp pre-/post-phase check; `isCleanWorkingTree` is the startup gate.
- `src/git/worktree.ts` (`addWorktree`, `removeWorktree`, `listEvolvingWorktrees`, `scrubBareRepoPlants`; `BareRepoPlantError`) — per-run worktree primitives per [spec §2.2](./specification.md). `addWorktree` runs `git worktree add -B`, then pre-creates the loose ref `refs/heads/evolving/<runId>` (S-R4-1), then sets `gc.auto = 0` on the worktree (S-R3-1); rolls back the worktree dir + branch on partial-state failure. `removeWorktree` falls back to a recursive `rm` if `git worktree remove --force` returns a `GitError`. `listEvolvingWorktrees` parses `git worktree list --porcelain` and filters to `evolving/*` branch refs. `scrubBareRepoPlants` refuses to proceed if any of `HEAD`, `objects`, `refs`, `packed-refs`, `index`, `config`, `description`, `info`, `branches`, `hooks` appear at the worktree root, or if a top-level symlink points outside the worktree, or if the `.git` pointer file content has been tampered with.
- `src/git/diff-summary.ts` refactored to consume `runGit` from the shared module — three callers now share one helper.

### Default agent prompts

- `src/agent-runtime/default-prompts.ts` — exports the four role prompts (`SCOUT_PROMPT_DEFAULT`, `WORKER_PROMPT_DEFAULT`, `GATEKEEPER_PROMPT_DEFAULT`, `RETROSPECTOR_PROMPT_DEFAULT`) plus a `PROMPT_FILES` map keyed by filename. Each prompt contains every clause spec §14 marks as required (binary success criteria, scope discipline, three-stage Gatekeeper evaluation, etc.). The orchestrator prepends the shared preamble (goal, history, autonomy framing, JSON Schema) at runtime; these files contain only role-specific guidance.
- `src/persistence/scaffold-prompts.ts` (`scaffoldPrompts(userRepoRoot) → { written, kept }`) — writes default agent prompts into `<userRepoRoot>/.evolving/prompts/` (flat, shared across runs). `mkdir -p` the dir, write each missing file, **never** overwrite existing files (humans evolve these). Used by `evolving init` and idempotent on re-run.

### Sandbox layer

- `src/sandbox/profile.ts` (`buildSandboxProfile(inputs) → SandboxProfile`) — pure profile builder (deny / allow lists per [spec §10](./specification.md#10-configuration-schema), rev 5). No I/O, no platform branching.
- `src/sandbox/manager.ts` (`createSandboxManager({ profile, asrt?, spawn?, platform? }) → SandboxManager`) — ASRT manager wrapper. Lazy-initializes the ASRT singleton on first spawn (passing an always-allow `SandboxAskCallback` when `profile.network.mode === "allow"` so the empty static allow-list doesn't silently block all domains; absent for `mode === "deny"` where the empty list does the intended block-all). `filterEnv` builds the spawned env from an allowlist (`PATH`, `LANG`, `TERM`, every `LC_*` locale variable, plus the configured `runtime.env.passthrough` set) and remaps `HOME` into the worktree-private `.home/`; macOS-only `TMPDIR` remap into the worktree; DI seams (`asrt`, `spawn`, `platform`) for unit tests.
- `src/sandbox/preflight.ts` (`sandboxPreflight(deps?) → PreflightResult`) — platform preflight: `bwrap` on Linux, `sandbox-exec` on macOS, refuses Windows. Run before any spawn so a misconfigured host fails the run cleanly.
- `src/sandbox/violations.ts` (`parseAsrtEvent(raw) → ViolationEvent`; `summarizeViolations(events, ctx) → ViolationSummary`; `AsrtRawEvent`, `ViolationEvent` types) — `parseAsrtEvent` is the integration layer that turns a raw ASRT `SandboxViolationEvent` (`{ line, command?, encodedCommand?, timestamp }`) into the project's structured `ViolationEvent` (best-effort path / category / action extraction across macOS sandbox-exec lines, bwrap stderr, network-host tokens, and parens/quote-wrapped subpath details; falls back to the raw line when no path is extractable). `summarizeViolations` is the pure summarizer: credential-root collapse (`~/.ssh`, `~/.aws`, `~/.config/gh`) plus `~/<rel>` rewriting plus top-5 ranking that emits the [spec §5](./specification.md#5-log-entry-schema) `ViolationSummary` shape. `runCycle.resolveViolations` calls them in sequence — the orchestrator owns the snapshot/persistence side, this module owns the parsing + collapse rules.

See [sandbox.md](./sandbox.md) for the two-layer model and the enforcement principle.

### Agent runtime

- `src/agent-runtime/loop-detector.ts` (loop-detector primitive) → [ADR 007](./decisions/007-defer-streaming-and-loop-detector.md)
- `src/agent-runtime/mcp-server.ts` (`buildEvolvingMcpServer`, `toSdkTool`, `mcpToolName`, `MCP_SERVER_NAME`) — converts the project's `Tool<T>[]` palette into a Claude Agent SDK in-process MCP server (`createSdkMcpServer`). Each tool's Zod object schema becomes the MCP tool's input schema; `ToolResult { data, isError }` becomes a `CallToolResult` with one text-content block; the per-tool `maxResultSizeChars` hard backstop runs after the tool's own size strategy. Tools are exposed to agents as `mcp__evolving__<name>`. → [ADR 006](./decisions/006-runtime-adapter.md)
- `src/agent-runtime/runtime.ts` (`createClaudeCliRuntime`, `createAiSdkRuntime`, `runtimeFromConfig`, `AgentRuntime`, `AgentResult`, `AgentRunOptions`) — implements [spec §2](./specification.md#2-agent-runtime-interface) over two backends. `claude-cli`: drives the Claude Agent SDK's `query()`; disables every Claude Code built-in via `tools: []`, wires the in-process MCP server via `mcpServers`, lists role tools in `allowedTools`; tracks the timestamp of every message in the SDK's stream and aborts with `status: "stalled"` when the inactivity gap exceeds the source-level threshold (currently 120s; internal `stallTimeoutMs` override used only by tests, not exposed via config). `ai-sdk`: in-process call to AI SDK v6's `generateText({ model, system, prompt, tools, stopWhen, abortSignal })`; tools come from `buildAiSdkTools`. No stall detection on `ai-sdk` — `generateText` resolves once, no intermediate event channel; documented in `runtime.md`. Both use the same race-guarded `AbortController` for per-phase timeout. Status maps: success → `ok`; event-stream inactivity (claude-cli only) → `stalled`; SDK error / generateText throw / non-`stop` finishReason → `error`; abort-fired by wall-clock timer → `timeout`. `runtimeFromConfig(config)` dispatches on `config.runtime.backend` with TS exhaustiveness. The `queryFn` and `generateTextFn` injection seams let tests exercise argv assembly and output extraction without real model calls. → [runtime.md](./runtime.md), [ADR 006](./decisions/006-runtime-adapter.md), [ADR 007](./decisions/007-defer-streaming-and-loop-detector.md), [ADR 014](./decisions/014-typed-crash-reason.md)
- `src/agent-runtime/ai-sdk-tools.ts` (`buildAiSdkTools`, `toAiSdkTool`, `ToolExecutionError`) — converts the project's `Tool<T>[]` palette into an AI SDK v6 `ToolSet`. Mirrors `mcp-server.ts` for the AI SDK shape: Zod input schema preserved verbatim, `applyHardBackstop` runs after the tool's own size strategy, `{ isError: true }` becomes a thrown `ToolExecutionError` (which AI SDK converts to a `tool-error` content part rather than crashing the call).
- `src/agent-runtime/run-agent.ts` (`runAgent`, `runScout`, `runWorker`, `runGatekeeper`, `runRetrospector`; `RunAgentBase`, `RunAgentResult`) — orchestrator-side wrapper around the runtime. Assembles the spec §14 shared preamble (project goal + cycle orientation + autonomy framing + output JSON Schema) on top of the human-edited role prompt; selects the role's toolset via `buildToolset`; translates `runtime.timeBudget.<phase>` from minutes to ms. Schema-validates the agent's structured output via the role's Zod schema with **one-shot retry** per spec §1 — first failure feeds the Zod error back as a follow-up user message, second failure returns `kind: "schema-failed"` for the orchestrator to map to a crash. Markdown code-fence wrapping (` ```json ... ``` `) is stripped before `JSON.parse` so common LLM output styles parse cleanly.

### Test tiers

- `tests/unit/` — pure-function unit tests (schemas, classifiers, history rendering, prompt assembly, etc.).
- `tests/integration/` — single-subsystem tests with real I/O (git, fs, ripgrep, lockfile, log writer/loader, MCP client/server in-process via `InMemoryTransport.createLinkedPair`).
- `tests/e2e/orchestrator/run-cycle.test.ts` — real-git cycle integration over a temp repo. `AgentRuntime` is the only mocked surface. Covers happy-keep, idle, discard-with-reset, baseline-fail, scout-timeout, worker-schema-fail, gatekeeper-timeout-with-reset, token-budget-exceeded at every phase, coverage-constraint, non-empty DiffStats, multi-cycle history accumulation, empty Worker commit, failing scalar metric.
- `tests/unit/orchestrator/run-cycle-violations.test.ts` — unit tests for the exported `snapshotViolationBaseline` / `resolveViolations` helpers. Covers duck-typed-store tolerance (test fakes that omit `getCount`/`getViolations`), zero-delta short-circuit, JSONL persistence to `<violationsDir>/<cycle>.jsonl`, raw-string timestamps, write-failure swallow, and the parse-then-summarize path (ASRT-shaped lines collapse by parsed path, not by raw line).
- `tests/e2e/cli/init.test.ts` — real-git `evolving init` (per-run worktree provisioning, `.gitignore` dedupe, interactive flow stores the prompted goal, empty-goal/unknown-backend rejection, **ai-sdk happy path with prompted model id, ai-sdk reject empty model**, `defaultPrompts` real-readline session over `PassThrough`/`Writable`, EOF-on-stdin → `input-error` instead of hanging, refusal to overwrite an existing `evolving.config.json`).
- `tests/e2e/cli/run.test.ts` — real-git `evolving run` preflight (branch / dirty-tree / config), single-cycle, lifetime token cap, max-cycles-without-progress, lockfile contention + stale-lock recovery, SIGINT mid-run reset + lock release, re-entrant SIGINT guard.
- `tests/e2e/runtime/claude-cli-smoke.test.ts` — env-gated real-subprocess smoke. Skipped unless `EVOLVING_E2E=1`. Drives `createClaudeCliRuntime()` against the real `@anthropic-ai/claude-agent-sdk` `query()` with a "respond with exactly this JSON literal" prompt; asserts `status: "ok"`, non-zero `tokensUsed`, and parsed-JSON match. Tripwire for SDK-version drift in the `Options` shape, the `SDKResultMessage` shape, and the four `usage` token fields.

### Quality gates

- `biome.json` (Biome v2: recommended + explicit denies for `noExplicitAny`, `noUnusedImports`, `noUnusedVariables`, `useImportType`, `useConst`)
- `bunfig.toml` (95% project-wide coverage floor; `src/cli.ts` excluded)
- `tsconfig.test.json` (test-typecheck target; `tsconfig.json` is the production build)
- `.husky/pre-commit` (lint-staged + typecheck), `.husky/pre-push` (`bun test`)
- `.github/workflows/ci.yml` (mirrors local gates)

See [ADR 009](./decisions/009-quality-gates.md) for the toolchain rationale.

---

## Not yet built

Order is roughly the next chunks we'd take in, but not strict — pick what unblocks the most downstream work.

- (none currently tracked)

---

## Known drift

If anything in the wiki currently disagrees with `src/`, list it here so a future chunk can reconcile rather than discovering it by accident. Empty is the goal state.

- Sandbox layer (macOS): `sandbox-exec` does not enforce `fsRead.deny` on credential roots
  (`~/.ssh`, `~/.aws`, `~/.config/gh`) — reads of `~/.ssh/id_rsa` from inside the sandbox
  return the file content. Symlink canonicalization (S-R4-5) is also unenforced — a symlink
  inside the worktree pointing at a deny-listed target leaks the target. Tripwire tests at
  `tests/integration/sandbox/sandbox-spawn.test.ts` fail under `EVOLVING_E2E=1` on macOS;
  they are the signal-bearer for when this gets fixed. Likely root cause: profile-to-ASRT
  translation in `src/sandbox/manager.ts`'s `profileToAsrtConfig` may need adjustment for
  macOS-specific deny semantics, or ASRT's macOS sandbox-profile generation has a gap.
  **Owner / next step:** macOS user re-running the tripwire test against a newer ASRT pin,
  or filing upstream against `@anthropic-ai/sandbox-runtime` if the gap reproduces against
  a hand-written `sandbox-exec` profile.
