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

The runtime seam:

1. The orchestrator resolves the per-phase directory (`.evolving/skills/<role>/`) and passes it to the runtime as `AgentRunOptions.skillsDir` — set only for Scout / Worker / Gatekeeper.
2. The backend adapter **stages** those skills into the backend's discovery layout and points the backend there. `assembleSystemPrompt` is untouched.

Neither CLI exposes a flag to load a skill from an arbitrary directory — each only scans fixed *discovery roots*. So each adapter copies the phase's skills into a throwaway temp directory laid out the way the backend scans, runs the agent against it, then removes it. The temp dir lives **outside** the worktree, so nothing is staged into the agent's working tree (the clean-worktree invariant, [ADR 028](./decisions/028-clean-managed-worktree-on-reset.md), holds). Skill scripts run under each backend's existing per-role sandbox — skills add no new trust surface.

## Backend support

Both backends surface staged skills to the model in headless mode (verified end-to-end). The shared helper is `stageSkills()`; the per-backend wiring differs only in the discovery root and how it's exposed:

| Backend | Staging mechanism | Status |
| --- | --- | --- |
| `codex` | Copy skills to `<temp>/skills/`, symlink the real codex home (auth/config) into `<temp>`, run `codex exec` with `CODEX_HOME=<temp>` (scans `$CODEX_HOME/skills`). **`HOME` stays real** so the Worker's git commit identity keeps working. | ✅ Verified, codex-cli 0.138.0 |
| `claude-code` | Copy skills to `<temp>/.claude/skills/`; pass `--add-dir <temp>` (Claude scans an added dir's `.claude/skills`). No env override; auth untouched. | ✅ Verified, Claude Code v2.1.170 |

**Staging augments, it doesn't wipe.** A staged run still sees the backend's bundled skills and the user's other discovery roots — only one root is replaced. For codex, the temp `CODEX_HOME` shadows just the user's `~/.codex/skills` for the duration of the run; bundled skills and `$HOME/.agents/skills` still load (which is why `HOME` is left real). For claude, `--add-dir` is purely additive — the user's own `.claude/skills` load alongside the staged set. And a phase with **no** evolving skills stages nothing — the backend runs with its full normal skill set, never empty.

**Verified end-to-end** against codex-cli 0.138.0 and Claude Code v2.1.170. Each backend's staging path is validated three ways: a deterministic "list your skills" probe (the staged skill appears in the model's catalog), unit tests on `stageSkills` plus each adapter's invocation, and a skip-if-absent e2e (`{codex,claude}-skills-smoke`) that stages a skill *outside the working tree* and asserts the model surfaces it. What would invalidate the mechanism: a backend changing its discovery roots (codex moving off `$CODEX_HOME/skills`, or claude changing `--add-dir` skill discovery) — the e2es trip loudly and the fix is confined to the one adapter's staging call.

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

## Design rationale

Two constraints shaped the design, and a handful of alternatives were weighed against them.

The hard constraint is **no system-prompt injection.** Stuffing a body of domain text into every phase's prompt burns context on every cycle whether or not the knowledge is relevant, and entangles human-evolved role prompts with domain knowledge. Native Agent-Skills loading with progressive disclosure gives exactly the "available but not resident" property we want, so we use it instead of injection.

The second constraint surfaced in testing: **neither backend exposes a flag to load a skill from an arbitrary directory** — each only scans fixed discovery roots (codex: `$CODEX_HOME/skills`, `$HOME/.agents/skills`, …; claude: `$CLAUDE_CONFIG_DIR/skills`, and any `--add-dir`'d directory's `.claude/skills`). Codex's `skills.config` setting only toggles *already-discovered* skills on/off — it does not register new ones. Staging into a discovery root is therefore the only mechanism that actually works.

Alternatives considered and rejected:

- **A `skills` config block listing skill names per phase.** A config block duplicates what the filesystem already encodes (which skills exist, for which phase) and adds a parse/validate/keep-in-sync surface. Dropping a folder in is the whole interaction.
- **Inject skill bodies into the system prompt.** The thing we explicitly refused — defeats progressive disclosure, taxes every cycle's context regardless of relevance, and couples role prompts to domain knowledge.
- **One shared skills set for all phases.** Loses the per-phase scoping that motivated the feature — a Gatekeeper-review skill is noise to the Scout.
- **Register skills by absolute path via a per-run flag (no staging).** No such flag exists on either CLI, so this doesn't work; staging into a discovery root is what we do instead.
- **Stage into the worktree's own discovery root** (`<worktree>/.agents/skills` or `.claude/skills`). Works, but writes into the agent's working tree per phase — risking the diff classifier, a `git add -A` by the Worker, and the clean-worktree invariant ([ADR 028](./decisions/028-clean-managed-worktree-on-reset.md)). The per-invocation temp dir avoids all of that.
