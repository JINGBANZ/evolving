# 033. Per-phase skills by directory convention, loaded natively (no prompt injection)

**Status:** accepted

## Context

We want to attach reusable **domain knowledge** to the pipeline — "here is how to optimize React render performance", "here is what good test coverage looks like in this codebase" — scoped to the phase that needs it (Scout / Worker / Gatekeeper). The constraint that shaped the design: this knowledge must **not be injected into the system prompt**. Stuffing a body of domain text into every phase's prompt burns context on every cycle whether or not the knowledge is relevant, and competes with the role prompt the human is evolving.

Both supported backends ship a native **Agent Skills** mechanism (the open `SKILL.md` standard) with *progressive disclosure* — only a skill's name + description sits in context until the model chooses to load its body. That is exactly the "available but not resident" property we want. But the two backends differ where it matters:

- **Codex** (`codex exec`) loads skills natively in headless mode.
- **Claude Code** (`claude -p`, verified v2.1.168) does **not** auto-invoke model-invocable skills in headless mode, and exposes no per-run skills-dir redirect beyond `--add-dir`. Headless skill loading is a no-op there today.

## Decision

A skill attaches to a phase **by location on disk**, with no config block. The shared, tracked tree is:

```
.evolving/skills/{scout,worker,gatekeeper}/<skill-name>/SKILL.md
```

Drop a skill under a phase folder and it applies to that phase — the directory structure *is* the contract, mirroring how `.evolving/prompts/<role>.md` already works. The folders are **created on demand**, not scaffolded by `evolving init`: the runtime gates on directory existence, so a skill works the moment it is added and a repo that uses no skills carries no empty skills tree. The how (file layout, the runtime seam, authoring) lives in [skills.md](../skills.md); this ADR records the choices.

Three consequences of the design:

- **No system-prompt injection, ever.** The orchestrator resolves the per-phase directory and hands it to the adapter as an absolute path (`AgentRunOptions.skillsDir`); each adapter maps it to its backend's native discovery. `assembleSystemPrompt` is untouched. Skills live at the `.evolving/` root, outside any worktree, so nothing is staged or written into the worktree ([ADR 028](./028-clean-managed-worktree-on-reset.md) holds).
- **Only the three in-pipeline phases carry skills.** The off-pipeline Retrospector and PR-writer never receive a skills directory.
- **Native loading is backend-asymmetric, and we accept that.** The Codex adapter wires skills through to `codex exec`; the Claude Code adapter deliberately ignores `skillsDir` (a documented no-op) rather than fake support by injecting text into the prompt — that would violate the core constraint. When Claude Code gains headless skill invocation, the adapter wires it the same way.

Skill scripts run under each backend's existing per-role sandbox — skills add no new trust surface.

## Alternatives considered

- **A `skills` config block listing skill names per phase.** Rejected in favor of pure directory convention: a config block duplicates what the filesystem already encodes (which skills exist, for which phase), and adds a parse/validate/keep-in-sync surface. Dropping a folder in is the whole interaction.
- **Inject skill bodies into the system prompt.** The thing we explicitly refused. Defeats progressive disclosure, taxes every cycle's context regardless of relevance, and entangles human-evolved role prompts with domain knowledge. Native loading exists precisely to avoid this.
- **One shared skills set for all phases.** Loses the per-phase scoping that motivated the feature — a Gatekeeper-review skill is noise to the Scout.
- **Block the feature until Claude Code supports headless skills.** Rejected: Codex users benefit now, the seam is backend-neutral, and the Claude path is a one-adapter change when upstream lands. Gating the whole feature on the weaker backend helps no one.
- **Stage skills into each backend's default discovery root (e.g. Codex's `$CODEX_HOME/skills/`, Claude's `.claude/skills/`) at run time.** More moving parts (temp dirs, symlinks, cleanup) and interacts with the worktree-clean invariant. Passing absolute skill paths through each backend's per-run lever keeps the worktree pristine and avoids staging.

## Consequences

- New skills integrate with zero plumbing changes: author a `SKILL.md`, drop it in the phase folder, done.
- The Retrospector's separation of concerns is preserved — humans author skills (domain knowledge) just as humans evolve prompts (role behavior); agents evolve neither.
- **Codex lever — verified against codex-cli 0.138.0.** Per-run skill enablement is `-c skills.config=[…]`, a **TOML** array of `{ path, enabled }` inline tables that registers a skill by **absolute path** — confirmed end-to-end: a skill placed at an arbitrary path outside Codex's default roots (`$CODEX_HOME/skills/`) loads and is surfaced to the model. Two subtleties the helper must respect, both verified: (1) `-c <value>` is parsed as TOML, so the array must use inline-table syntax `[{path="…", enabled=true}]` — a JSON array of objects is rejected with `invalid type: string … expected a sequence`, which crashes the run, not a silent no-op; (2) `enabled` is a required field. The translation is isolated in `buildCodexSkillsArgs`, asserted by unit tests on its TOML output shape, and exercised by the codex-skills-smoke e2e, which plants a skill whose body holds a unique secret word and asserts the model can read it — proof the skill *loaded*, not merely that the arg parsed. Until a skill is dropped in, the codepath emits nothing, so default runs are unaffected.
- What would invalidate this: a future Codex renaming the `skills.config` key or changing the struct. The e2e trips loudly in that case; the fix is confined to the one helper.
