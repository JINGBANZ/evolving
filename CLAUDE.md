# CLAUDE.md

Guide for any Claude session working in this repo. Read this first.

## What Evolving is

A CLI tool that runs a fixed **Scout → Worker → Gatekeeper** pipeline in a loop to autonomously iterate on a codebase toward a user-defined goal. Every cycle ends in `keep`, `discard`, `crash`, or `idle` — a kept cycle is one git commit; everything else leaves no trace. Humans evolve the agent prompts; agents evolve the project.

**Status:** draft specification. Implementation has started (`src/`) but is early — currently a CLI entry point, a loop detector primitive, and two tool helpers.

## Repo layout

```
CLAUDE.md         You are here. Project identity + universal rules.
README.md         Public-facing project description.
LICENSE           MIT.
src/              Implementation.
  cli.ts          CLI entry point.
  agent/          Agent runtime primitives.
  tool/           Tool-layer utilities (e.g., command output truncation).
wiki/             Living project documentation. See wiki/index.md for the page list.
```

## Working rules

These apply to all work in this repo, not just documentation.

### Keep `src/` and `wiki/` in sync.

The wiki describes the contract; the code implements it. When they disagree, one of them is wrong — figure out which, fix it, and move on.

- If `src/` changes and the spec is stale → update the spec.
- If the spec changes and `src/` is stale → update the code (open an ADR first if the change is non-obvious).
- Never write code that contradicts the spec without updating the spec first, or flagging the conflict to the human.

### Check the spec before adding new agents, tools, or commands.

New agent roles, new tools, new CLI commands, and new log entry types are all defined in `wiki/specification.md`. Extend the existing schemas; don't invent parallel ones. If the spec doesn't cover what you need, say so explicitly rather than improvising.

## Editing the wiki

When working on any file under `wiki/`, read `wiki/CLAUDE.md` first. It defines the conventions for keeping the wiki a healthy, living knowledge base (when to create new pages, when to write an ADR, how to cross-reference, etc.). Those rules aren't repeated here — this file is about the project, not about maintaining its documentation.
