# 033. Agent-driven `evolving init` (scripted loop, CLI-owned config write)

**Status:** accepted

## Context

`evolving init` used to collect the run's goal as a raw readline string and hardcode `testing.command` to `"npm test"`. Both are poor defaults: an unrefined goal makes the Scout's job harder, and a wrong test command silently breaks the Gatekeeper on the first cycle. We wanted init to *help* the user — after they pick a backend, spawn an agent that produces a well-written goal and confirms the test command the Gatekeeper will run.

Three forces shaped how: the existing `AgentRuntime` is one-shot and non-interactive (it writes a single user message, closes stdin, returns the final text); the repo enforces a 95% per-file coverage floor and leans on injectable test seams; and the init agent runs *before* `.evolving/config.json` and `.evolving/prompts/` exist, so it can't use the `runAgent` / `RunAgentBase` pipeline plumbing (which require a `Config` and the per-role prompt files).

## Decision

Three sub-decisions, taken together:

1. **Scripted multi-turn loop, not a live interactive session.** TypeScript drives a fixed Q&A: the CLI asks the rough goal, calls the one-shot agent to refine it and propose a test command, then confirms the command (a blank line accepts; non-blank feedback re-runs the agent, bounded by a refine cap). No PTY/inherited-stdio "talk to the agent live" session.

2. **The CLI writes the config from a structured handoff.** The agent returns `{ goal, testCommand }` (validated by the new `initAgentOutput` schema, with the same one-shot schema-retry the cycle loop uses); the CLI writes `.evolving/config.json` through the existing `buildConfig` path. The agent never writes the file.

3. **Detect + confirm, no execution.** The agent proposes the test command from repo inspection; the user confirms. Init does not run the candidate command.

The init agent is off-pipeline: it builds a runtime directly from the chosen backend via `runtimeForBackend` and runs with `role: "scout"` purely to select each adapter's **read-only** sandbox profile. A failure surfaces as a dedicated `init-agent-failed` exit.

## Alternatives considered

- **True interactive session** (spawn the backend CLI with inherited stdio and let the agent converse, even write the config itself). Most "agent-driven", but a large new primitive that fits the seam-based, 95%-coverage testing model poorly — a live PTY conversation can't be unit-tested without stubbing out exactly the glue that would carry the risk. Rejected for the scripted loop.

- **Agent writes `config.json` directly** via its file tools. Bypasses the Zod validation and the deterministic `buildConfig` / gitignore / prompt-scaffold path, and risks a malformed config. Rejected in favor of the validated handoff.

- **Run the candidate test command during init** to verify it works. Safer config, but adds a potentially slow execution step and breaks the "init is fast, deterministic setup" shape. Rejected for detect + confirm.

- **A dedicated `AgentRole`** (e.g. `initializer`) instead of reusing `"scout"`. Cleaner semantically, but would expand the `AgentRole` union across every adapter's exhaustive switch and `buildClaudeSettings`, and the spec's role taxonomy, for an off-pipeline helper whose only need is the read-only profile scout already defines. Reused `"scout"` as the profile selector instead.

## Consequences

- `testing.command` is now whatever the user confirms, not a hardcoded `"npm test"`.
- A new schema (`initAgentOutput`) and a new exit kind (`init-agent-failed`) are contract surface, documented in spec §11.
- `parseOutput` / `composeRetryInput` are exported from `run-agent.ts` so the init agent shares the exact parse/retry contract instead of duplicating it; `runtimeForBackend` is extracted from `runtimeFromConfig` so backend → adapter dispatch stays single-sourced.
- The init agent's system prompt lives as a centralized constant (`INIT_AGENT_PROMPT_DEFAULT` in `src/agent-runtime/default-prompts.ts`, alongside the role prompts and `OUTPUT_JSON_ONLY_INSTRUCTION`), but is **not** scaffolded to `.evolving/prompts/` — it is orchestration glue, not human-evolvable per-run DNA, and the init agent runs before the scaffold step anyway.
- What would invalidate this: if the runtime gains a first-class interactive/multi-turn session API, the scripted loop could be replaced by a genuine conversation; if a second off-pipeline read-only agent appears, a shared dedicated role may become worth the taxonomy cost.
