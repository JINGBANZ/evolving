# Status

> Snapshot of what is built right now. Edited in place at the close of every chunk per [`CLAUDE.md`](./CLAUDE.md) → "Chunk completion checklist". A file-pointer claim either resolves to a real file in `src/` or this page is wrong.

This page is the entry point for picking up the project mid-stream. Read [`index.md`](./index.md) first, then this, then the relevant core page (`architecture.md`, `specification.md`, `runtime.md`).

---

## Built

Each item lists `file → spec section / ADR` so a fresh reader can verify by opening the file and confirming the contract.

### Schemas (Zod v4 + JSON Schema export per module)

- `src/schema/test-result.ts` → [spec §4](./specification.md#4-test-result-interface)
- `src/schema/config.ts` → [spec §10](./specification.md#10-configuration-schema)
- `src/schema/log-entry.ts` (`CycleEntry` discriminated union, `DiffStats`, `ScalarStats`, `TestSnapshot`) → [spec §5](./specification.md#5-log-entry-schema), [ADR 003](./decisions/003-unified-learnings-field.md), [ADR 005](./decisions/005-scalar-metrics.md)
- `src/schema/agent-output.ts` (`ScoutOutput` discriminated union, `WorkerOutput`, `GatekeeperOutput`, `RetrospectorOutput`) → [spec §1](./specification.md#1-agent-output-schemas)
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
- `src/tool/mutation-policy.ts` (`checkMutationPath` — shared write/delete validator: cwd-scope, `.git/` layer-1 block, protected paths, allowed extensions) → [spec §10 enforcement model](./specification.md#enforcement-model)
- `src/tool/validate-command.ts` (`validateCommand` — pure compound + allowlist gate; `tokenizeCommand` — quote-aware argv splitter) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent), [spec §10 enforcement model](./specification.md#enforcement-model)
- `src/tool/read-file.ts` (`readFile` — line-based pagination, cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/list-files.ts` (`listFiles` — single-level head-limited directory listing, cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/run-command.ts` (`createRunCommand` factory — closure over allowlist + timeout; `shell: false` execution; head+marker+spill output truncation) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/search-files.ts` (`searchFiles` — ripgrep wrapper; head-limited matches with `wasTruncated`; cwd-scoped) → [spec §3 tool layer table](./specification.md#tool-layer-contract)
- `src/tool/write-file.ts` (`createWriteFile` factory — runs through `checkMutationPath`, creates parent dirs, returns byte count) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent)
- `src/tool/delete-file.ts` (`createDeleteFile` factory — same path checks as write minus the extension allowlist; only constructed when `boundaries.allowDelete: true`) → [spec §10 enforcement model](./specification.md#enforcement-model)
- `src/tool/read-log.ts` (`createReadLog` factory — Retrospector-only; `limit` clamped to `maxWindowSize` inside the tool; status filter; most-recent-first; malformed lines skipped with a count) → [spec §3 readLog](./specification.md#readlog-retrospector-only)
- `src/tool/scoped-read-file.ts` (`createScopedReadFile` factory — same pagination as `readFile` but rejects paths outside a caller-supplied glob set; the Retrospector's variant) → [spec §3 tool permissions](./specification.md#3-tool-permissions-per-agent)

### Per-role toolset assembly

- `src/agent-runtime/toolset.ts` (`buildToolset(role, config, paths) → Tool[]`) returns the exact palette per role from spec §3 — Scout/Gatekeeper read-only; Worker adds `runCommand` + `writeFile` (+ `deleteFile` when `boundaries.allowDelete: true`); Retrospector gets `readLog` + a scoped `readFile` for `.evolving/prompts/*.md`. `aggregateAllowedCommands(config)` merges `boundaries.allowedCommands` + `[testing.command]` + `metrics[*].command` per spec §3 line 188 + §10 line 512. `defaultRetrospectorGlobs()` covers default + tagged prompt directories.

### Persistence

- `src/persistence/config-loader.ts` (`loadConfig(path) → Config`; `ConfigError` with the offending path attached) — reads `evolving.config.json`, validates via the Zod schema, surfaces field-level errors. Fail-fast: a malformed config aborts the run rather than silently using defaults.
- `src/persistence/tag-paths.ts` (`resolveTagPaths(cwd, tag) → TagPaths`; `DEFAULT_TAG = "main"`) — pure path math for the file layout in spec §11. Default tag flat at the repo root; non-default tags namespaced under `.evolving/<tag>/`.
- `src/persistence/log-writer.ts` (`appendCycleEntry(logPath, entry)`) — Zod-validates the entry, mkdir-p's the parent, appends one JSONL line. The writer side of the read pair with `src/tool/read-log.ts`.

### History summarization

- `src/agent-runtime/history.ts` (`summarizeHistory(entries, opts) → string`) — pure renderer for the Scout's prompt context per spec §8: last `recentCount` (default 20) entries in full with their `learnings`, older entries compressed to status counts + kept-titles + double-discards + a "things to remember" list. Char-based token estimation; over-budget trims older summary first, preserving the remembrance list as the highest signal-per-token chunk.

### Crash-learnings synthesizer

- `src/agent-runtime/crash-learnings.ts` (`synthesizeCrashLearnings(phase, error) → string`) — pure, deterministic per-phase sentence generator for `CrashEntry.learnings` per spec §6. Worker phase distinguishes timeout / token-budget / tool-rejection variants by sniffing the error message, with a fallback for unrecognized causes. The orchestrator writes the result onto the crash log entry — agents can't, since the agent didn't finish.

### Lockfile primitives

- `src/persistence/lockfile.ts` (`acquireLock`, `releaseLock`, `readLock`, `isPidAlive`, `LockHeldError`) — atomic create via `O_CREAT|O_EXCL` (`flag: "wx"`), PID liveness probe via signal 0, stale-lock replacement with a one-line warning the caller surfaces, idempotent release. Per spec §9. Signal handlers (SIGINT/SIGTERM → release + git reset) live in the orchestrator, not here.

### Scalar metrics runner

- `src/orchestrator/metrics-runner.ts` (`runMetrics(opts) → MetricSnapshot`; `mergeScalarStats(baseline, postWork, metrics) → ScalarStats`) — spawns each configured metric command at baseline + post-work, parses numeric stdout, records `null` on failure, non-numeric output, compound rejection, timeout, or skip via `sampleEveryNCycles`. Compound rejection reuses `validateCommand` with `[entry.command]` as the implicit single-entry allowlist (per spec §10 line 513). Merge step computes the `improved` flag from the configured `direction`; observational metrics (no direction) get `improved: null` per spec §5.

### Built-in metrics

- `src/orchestrator/builtin-metrics.ts` (`runBuiltinLoc(opts) → LocResult`) — orchestrator-side LOC computation per spec §10. Tries `tokei --output json` first, falls back to `cloc --json .` if tokei is missing, exits non-zero, or produces unusable output. `LocResult` discriminates "neither tool on PATH" (`source: null`) from "tool ran but result was unusable" (`source: "tokei"|"cloc"`, `value: null`) so the orchestrator can log the "brew install tokei" hint at most once per run. Bypasses the user-config compound-rejection gate per [ADR 012](./decisions/012-no-compound-metric-commands.md) — no user command is involved.

### Authoritative test runner

- `src/orchestrator/test-runner.ts` (`runTests(opts) → TestResult`; `parseTestOutput(raw, success)`) — orchestrator-owned test execution per spec §4. Same compound-rejection gate as `runCommand` (defense-in-depth against malformed config). Captures combined stdout/stderr; parses passed/failed/skipped/coverage best-effort across bun, jest, vitest, and istanbul-style outputs; falls back to 0 + the verbatim `raw` field when patterns don't match. `success` is driven by exit code — the single non-fuzzy signal we always have. The Worker may run tests during its phase for self-correction, but the Gatekeeper sees only `runTests`'s output.

### Cycle loop

- `src/orchestrator/run-cycle.ts` (`runCycle(deps) → CycleEntry`) — wires every primitive per spec §6. Captures the git checkpoint, runs baseline tests + scalar metrics + built-in LOC, injects the coverage-gating constraint into the Scout's input when below threshold, runs Scout → Worker → post-work tests + metrics → diff classifier → Gatekeeper, and resolves into one of `keep`/`discard`/`crash`/`idle`. Discard and crash branches reset to the checkpoint via `git reset --hard` (untracked files survive — see `git/checkpoint.ts`). Cumulative `safety.maxTokensPerCycle` enforcement runs after each agent phase. The function is pure-ish: it returns the assembled `CycleEntry` and does no log-writing or signal handling — those are caller (CLI) concerns. Built-in LOC is packed into `metrics.loc` as an observational scalar (no direction); the entry is omitted entirely when neither tokei nor cloc is on PATH.

### CLI commands (`init`, `run`)

- `src/persistence/load-history.ts` (`loadHistory(logPath) → { entries, malformedSkipped }`) — reader counterpart to `appendCycleEntry`. Loads every well-formed `CycleEntry` from `evolving.log.jsonl`; missing file is the first-run case (returns empty); malformed JSON / Zod-invalid lines are counted but never abort the load.
- `src/cli/init.ts` (`initCommand(opts, io)`) — non-interactive `evolving init` per spec §11. Writes a default `evolving.config.json` (skipped if present, overwritten with `--reinit`), creates / switches to the `evolving/<tag>` branch, scaffolds `.evolving/prompts/*.md` (or `.evolving/<tag>/prompts/*.md` for non-default tags) without overwriting existing files, and ensures `.gitignore` contains the evolving block. Idempotent: re-running on an initialized repo only touches what's missing.
- `src/cli/run.ts` (`runCommand(opts, io) → RunCommandExit`) — outer loop the CLI invokes. Pre-flights branch + clean tree, acquires the lockfile, installs SIGINT/SIGTERM handlers (reset cycle-checkpoint + release lock), then drives `runCycle` repeatedly. Reloads history between cycles, persists each `CycleEntry` via `appendCycleEntry`, and enforces `safety.maxCyclesWithoutProgress` + `safety.maxTotalTokens` between cycles. Discriminated `RunCommandExit` returns one of `ok | stopped | lock-held | branch-error | dirty-tree | config-error`. Test seams: `runtimeFactory`, `installSignalHandlers`, `print` — tests drive multi-cycle runs without spawning Claude Code or polluting `process` listeners.
- `src/cli/render-history.ts` (`renderHistory(entries, opts) → string`) — pure renderer for spec §12. Produces the transparency table (`Cycle  Status  Duration  Tokens  Coverage  Task`), summary footer (counts, keep rate, avg duration, cumulative tokens, coverage trend), and one sparkline per coverage / configured scalar metric / `keep-rate` / `tokens/cy`. Sparklines use the eight Unicode block characters with a fixed 24-cell width — bucketed when `entries.length > 24`, one cell per cycle otherwise. `--all` overrides the default 50-cycle window; `--since N` filters to `cycle ≥ N`.
- `src/cli/history.ts` (`historyCommand(opts, io) → HistoryCommandExit`) — read-only command. Resolves tag paths, calls `loadHistory`, surfaces the malformed-line count if any, and prints the renderer's output. No git, lockfile, or config involvement — independent of the rest of the orchestrator.
- `src/cli/render-retrospective.ts` (`renderRetrospective({ output, meta }) → string`) — pure markdown renderer for spec §13. Produces the artifact body: header (timestamp, window size, cycle range, status counts), `## Observed Patterns` numbered list with cited cycles, `## Suggested Prompt Edits` grouped by `promptFile` so two suggestions for the same file share one heading, each suggestion rendered as `**Rationale:** …` plus a fenced ```diff code block.
- `src/cli/retrospect.ts` (`retrospectCommand(opts, io) → RetrospectCommandExit`) — off-pipeline Retrospector flow. Loads config + history (last `config.retrospect.windowSize` cycles), reads the three in-pipeline prompt files verbatim, composes an input bundling the log window + prompts, and invokes `runRetrospector`. On `kind: "ok"` the renderer's output is written to `.evolving/retrospectives/<ISO-timestamp>.md`; on `schema-failed`/`runtime-failed` the artifact is **not** written (spec §13 step 4) and a `kind: "agent-error"` exit is returned. Test seam: `runtimeFactory`.
- `src/cli/merge.ts` (`mergeCommand(opts, io) → MergeCommandExit`; `defaultConfirm`) — interactive merge of `evolving/<tag>` into the user's main branch (architecture §9). Pre-flights: source/target branches exist, HEAD is not detached, working tree is clean. Prints a summary (commits-to-merge oneline log + `--shortstat`), prompts for confirmation, then `git checkout <target>` + `git merge --no-edit <source>`. A failing `git merge` is probed via `git ls-files -u` so the user-visible message discriminates a real conflict from an unrelated failure (hook rejection, signing). Discriminated `MergeCommandExit` returns one of `ok | aborted | branch-error | dirty-tree | merge-failed { unmergedPaths }`. Test seam: `confirm`.
- `src/cli.ts` — entry point. Dispatches `init`, `run` (with `--tag`, `--once`, `--reinit`), `history` (with `--tag`, `--all`, `--since <cycle>`), `retrospect` (with `--tag`), `merge` (with `--tag`, `--into <branch>`); other commands return the "not yet implemented" stub with help text linking to the README.

### Git plumbing primitives

- `src/git/run-git.ts` (`runGit(cwd, args) → Promise<string>`; `GitError` with `args` + `exitCode`) — shared subprocess helper. `--no-optional-locks` keeps these calls from deadlocking with concurrent user-side git operations.
- `src/git/checkpoint.ts` (`getCurrentCommitHash`, `resetToCommit`) — captures HEAD at cycle start; `resetToCommit` runs `git reset --hard <hash>` and **deliberately does not** call `git clean -fd`, so untracked user files survive a discard/crash per spec §6.
- `src/git/branch.ts` (`getCurrentBranch`, `verifyOnBranch`, `isCleanWorkingTree`, `BranchSafetyError`) — branch-safety guards for the orchestrator. `verifyOnBranch` is a sharp pre-/post-phase check; `isCleanWorkingTree` is the startup gate.
- `src/git/diff-summary.ts` refactored to consume `runGit` from the shared module — three callers now share one helper.

### Default agent prompts

- `src/agent-runtime/default-prompts.ts` — exports the four role prompts (`SCOUT_PROMPT_DEFAULT`, `WORKER_PROMPT_DEFAULT`, `GATEKEEPER_PROMPT_DEFAULT`, `RETROSPECTOR_PROMPT_DEFAULT`) plus a `PROMPT_FILES` map keyed by filename. Each prompt contains every clause spec §14 marks as required (binary success criteria, scope discipline, three-stage Gatekeeper evaluation, etc.). The orchestrator prepends the shared preamble (goal, history, autonomy framing, JSON Schema) at runtime; these files contain only role-specific guidance.
- `src/persistence/scaffold-prompts.ts` (`scaffoldPrompts(promptsDir) → { written, kept }`) — `mkdir -p` the dir, write each missing file, **never** overwrite existing files (humans evolve these). Used by `evolving init` and idempotent on re-run.

### Agent runtime

- `src/agent-runtime/loop-detector.ts` (loop-detector primitive) → [ADR 007](./decisions/007-defer-streaming-and-loop-detector.md)
- `src/agent-runtime/mcp-server.ts` (`buildEvolvingMcpServer`, `toSdkTool`, `mcpToolName`, `MCP_SERVER_NAME`) — converts the project's `Tool<T>[]` palette into a Claude Agent SDK in-process MCP server (`createSdkMcpServer`). Each tool's Zod object schema becomes the MCP tool's input schema; `ToolResult { data, isError }` becomes a `CallToolResult` with one text-content block; the per-tool `maxResultSizeChars` hard backstop runs after the tool's own size strategy. Tools are exposed to agents as `mcp__evolving__<name>`. → [ADR 006](./decisions/006-runtime-adapter.md)
- `src/agent-runtime/runtime.ts` (`createClaudeCliRuntime`, `AgentRuntime`, `AgentResult`, `AgentRunOptions`) — implements [spec §2](./specification.md#2-agent-runtime-interface) over the Claude Agent SDK's `query()`. Disables every Claude Code built-in via `tools: []` (future-proof; no maintenance deny-list), wires our MCP server via `mcpServers`, lists role tools in `allowedTools`, and uses an `AbortController` for the per-phase timeout. Status maps: `result: success` → `ok`; `result: error_*` or query-throws → `error`; abort-fired → `timeout`. The `queryFn` injection seam lets tests exercise argv assembly, output extraction, and timeout handling without spawning a real Claude Code process. → [runtime.md](./runtime.md), [ADR 006](./decisions/006-runtime-adapter.md), [ADR 007](./decisions/007-defer-streaming-and-loop-detector.md)
- `src/agent-runtime/run-agent.ts` (`runAgent`, `runScout`, `runWorker`, `runGatekeeper`, `runRetrospector`; `RunAgentBase`, `RunAgentResult`) — orchestrator-side wrapper around the runtime. Assembles the spec §14 shared preamble (project goal + cycle orientation + autonomy framing + output JSON Schema) on top of the human-edited role prompt; selects the role's toolset via `buildToolset`; translates `runtime.timeBudget.<phase>` from minutes to ms. Schema-validates the agent's structured output via the role's Zod schema with **one-shot retry** per spec §1 — first failure feeds the Zod error back as a follow-up user message, second failure returns `kind: "schema-failed"` for the orchestrator to map to a crash. Markdown code-fence wrapping (` ```json ... ``` `) is stripped before `JSON.parse` so common LLM output styles parse cleanly.

### CLI entry

- `src/cli.ts` — thin entry stub. Routes commands; no command implementations yet.

### Test tiers

- `tests/unit/` — pure-function unit tests (schemas, classifiers, history rendering, prompt assembly, etc.).
- `tests/integration/` — single-subsystem tests with real I/O (git, fs, ripgrep, lockfile, log writer/loader, MCP client/server in-process via `InMemoryTransport.createLinkedPair`).
- `tests/e2e/orchestrator/run-cycle.test.ts` — real-git cycle integration over a temp repo. `AgentRuntime` is the only mocked surface. Covers happy-keep, idle, discard-with-reset, baseline-fail, scout-timeout, worker-schema-fail, gatekeeper-timeout-with-reset, token-budget-exceeded at every phase, coverage-constraint, non-empty DiffStats, multi-cycle history accumulation, empty Worker commit, failing scalar metric.
- `tests/e2e/cli/init.test.ts` — real-git `evolving init` (default + named tag, idempotency, `--reinit`, `.gitignore` dedupe, re-init preserves committed history).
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

### CLI commands not yet wired

- `init` interactive prompts. v1 writes a default config template; the user edits `evolving.config.json` after init. Interactive goal/boundary prompts can come later.

---

## Known drift

If anything in the wiki currently disagrees with `src/`, list it here so a future chunk can reconcile rather than discovering it by accident. Empty is the goal state.

- **`readFile` body duplicated in `scoped-read-file.ts`.** The pagination + EOF-marker + path-scope flow is reimplemented rather than wrapped (no clean post-process hook for the additional glob check). Risk: header format / pagination semantics drift between the two files. Fix when next touching either: extract a shared inner helper. Tracked here so the next edit in this neighborhood doesn't compound the duplication.
- **Retrospector glob narrowing belongs to the orchestrator chunk.** `defaultRetrospectorGlobs()` returns both `.evolving/prompts/*.md` and `.evolving/*/prompts/*.md`. That's the right fallback for callers that don't yet know the active tag, but the orchestrator should pass a single tag-narrowed glob (`.evolving/prompts/*.md` for `main`, `.evolving/<tag>/prompts/*.md` otherwise) so the Retrospector cannot inspect prompts from other tags. Wire this in the orchestrator chunk.
- **`MetricSnapshot` collapses every failure cause into `null`.** `runMetrics` returns `null` whether the cause was compound rejection, non-zero exit, non-numeric stdout, timeout, spawn error, or `sampleEveryNCycles` skip. Spec §10's wire shape (`number | null`) doesn't carry a reason, so this matches the spec — but the orchestrator wire-up chunk needs a logging surface so a user can distinguish "metric is misconfigured" from "metric was skipped this cycle." Resolve before metrics run autonomously.
