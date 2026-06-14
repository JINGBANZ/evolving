# Wiki index

Single source of truth for "what pages exist in this wiki." Keep this in sync when you add, rename, or remove a page — it's the navigation layer any fresh reader (human or agent) starts from.

## Start here (mid-stream context handover)

- [status.md](./status.md) — what is built right now, with file pointers, and what is not yet built. Read this first if you're picking the project up mid-stream.

## Core pages

- [architecture.md](./architecture.md) — vision, the cycle loop, agent roles, safety model, CLI surface.
- [specification.md](./specification.md) — schemas, orchestrator pseudocode, config shape, per-agent prompt contracts.
- [dashboard.md](./dashboard.md) — `evolving dashboard`: the read-only live browser view of a run's cycle log (SSE transport, log-tailing, SSH-tunnel remote access).
- [runtime.md](./runtime.md) — how each backend (`claude-code`, `codex`) runs a phase: invocation shape, tool wiring, tripwires, maintenance invariants.
- [skills.md](./skills.md) — per-phase domain skills: the directory convention, native loading with progressive disclosure (no prompt injection), backend support, authoring.
- [sandbox.md](./sandbox.md) — two-layer dual-isolation model (worktree partition + ASRT process sandbox); deny/allow rules and platform enforcement.
- [runtime-backend-survey.md](./runtime-backend-survey.md) — reference notes on candidate subagent CLIs (Codex CLI, Goose) for future `AgentRuntime` adapters: install/invoke surface, output schema, tool injection, scope control, footguns.

## Decision log

- [decisions/](./decisions/) — ADRs for non-obvious design choices. Individual ADRs are listed in [decisions/README.md](./decisions/README.md).

## Meta

- [CLAUDE.md](./CLAUDE.md) — conventions for maintaining this wiki. Read before editing any wiki file.
