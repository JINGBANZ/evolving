# Skills

A **skill** is a self-contained bundle of domain knowledge attached to one pipeline phase — "how to optimize React render performance", "what good coverage looks like in this codebase", "the gotchas of this project's auth layer". It is the durable, portable form of the kind of guidance a human would otherwise paste into a prompt every cycle. Skills are **human-authored**, just as system prompts are human-evolved; agents author neither.

Skills follow the open [Agent Skills](https://agentskills.io) standard (`SKILL.md`), so the same skill works across backends that support it.

## The convention

A skill attaches to a phase **by location on disk** — there is no config entry:

```
.evolving/skills/
  scout/<skill-name>/SKILL.md       # available to the Scout
  worker/<skill-name>/SKILL.md      # available to the Worker
  gatekeeper/<skill-name>/SKILL.md  # available to the Gatekeeper
```

The phase folder name is the contract: a skill under `worker/` is offered to the Worker and nothing else. Only the three in-pipeline phases carry skills — the off-pipeline Retrospector and PR-writer never do.

**Folders are created on demand, not by `evolving init`.** To add a skill, make the phase folder if it doesn't exist and drop the skill in:

```
mkdir -p .evolving/skills/worker/react-perf
$EDITOR .evolving/skills/worker/react-perf/SKILL.md
git add .evolving/skills/worker/react-perf
```

`.evolving/skills/` is tracked in git and shared across all runs (like `.evolving/prompts/`), so a committed skill travels with the repo. Nothing under it is scaffolded or gitignored.

## How a skill is loaded

The defining constraint: **a skill is never injected into the system prompt.** Instead each backend loads it through its **native** Agent-Skills mechanism with *progressive disclosure* — only the skill's name and description sit in context; the body loads on demand if and when the agent decides the skill is relevant. Domain knowledge is available without taxing every cycle's context window or competing with the role prompt the human is evolving.

The runtime seam is deliberately thin:

1. The orchestrator resolves the per-phase directory (`.evolving/skills/<role>/`) and passes it to the runtime as `AgentRunOptions.skillsDir` — set only for Scout / Worker / Gatekeeper.
2. The backend adapter maps that directory to its native lever. `assembleSystemPrompt` is untouched.

Skills live at the `.evolving/` root, outside any run's git worktree, so they are referenced by absolute path and nothing is staged into the worktree (the clean-worktree invariant, [ADR 028](./decisions/028-clean-managed-worktree-on-reset.md), is preserved). Skill scripts run under each backend's existing per-role sandbox — skills add no new trust surface.

## Backend support

| Backend | Native skills in headless mode | Behavior |
| --- | --- | --- |
| `codex` | Yes | The adapter enumerates `<phase>/<name>/SKILL.md` and registers each with `codex exec` by absolute path via `-c skills.config=[{path="…", enabled=true}]`. Skills load natively with progressive disclosure. Verified against codex-cli 0.138.0. |
| `claude-code` | No (as of v2.1.168) | `claude -p` does not auto-invoke model-invocable skills in headless mode, and offers no per-run skills-dir redirect. The adapter ignores `skillsDir` — skills are inert here until upstream adds headless invocation. It deliberately does **not** fall back to prompt injection. |
| `ai-sdk` | n/a | Ships an empty tool palette; no skill mechanism. |

The asymmetry is intentional and contained: the seam is backend-neutral, so Claude Code becomes a one-adapter change the day upstream supports headless skills. See [ADR 033](./decisions/033-skills-per-phase-convention.md) for the rationale and the Codex-lever verification note.

## Authoring a skill

A skill is a directory with a `SKILL.md` whose YAML frontmatter carries at least a `name` and a `description` — the description is what the agent sees when deciding whether to load the skill, so write it as a precise "use this when…" trigger. The body holds the actual guidance, and the directory may carry supporting files (references, scripts) the standard allows.

```markdown
---
name: react-perf
description: Use when changing React components — how to avoid re-render cascades without altering rendered output.
---

## Domain knowledge
React re-renders cascade through context consumers…

## High-leverage moves
- Memoize selector-derived props at the boundary, not inside hot components.
- …
```

## Skills vs. prompts

Skills and system prompts are both human-authored and both shared across runs, but they answer different questions:

- **Prompts** (`.evolving/prompts/<role>.md`) define *role behavior* — how the Scout picks tasks, how the Gatekeeper judges. Humans evolve them, optionally with the Retrospector's help.
- **Skills** (`.evolving/skills/<phase>/`) supply *domain knowledge* the role draws on when relevant.

Keeping them separate means the Retrospector can keep evolving role behavior without touching domain knowledge, and a skill can be shared between repos independent of either project's prompts. The separation of concerns mirrors the project's governing principle: **humans evolve the prompts and author the skills; the agents evolve the project.**
