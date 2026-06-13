# 033. Per-phase skills by directory convention, loaded natively (no prompt injection)

**Status:** accepted

## Context

We want to attach reusable **domain knowledge** to the pipeline — "here is how to optimize React render performance", "here is what good test coverage looks like in this codebase" — scoped to the phase that needs it (Scout / Worker / Gatekeeper). The constraint that shaped the design: this knowledge must **not be injected into the system prompt**. Stuffing a body of domain text into every phase's prompt burns context on every cycle whether or not the knowledge is relevant, and competes with the role prompt the human is evolving.

Both supported backends ship a native **Agent Skills** mechanism (the open `SKILL.md` standard) with *progressive disclosure* — only a skill's name + description sits in context until the model chooses to load its body. That is exactly the "available but not resident" property we want, and **both load skills headlessly** (verified: `codex exec` 0.138.0 and `claude -p` 2.1.170 each surface a skill to the model).

The catch — discovered by testing against the real CLIs — is that **neither backend exposes a flag to load a skill from an arbitrary directory.** Each only scans fixed *discovery roots* (Codex: `.agents/skills`, `$HOME/.agents/skills`, …; Claude: `$CLAUDE_CONFIG_DIR/skills`, and any `--add-dir`'d directory's `.claude/skills`). Codex's `skills.config` setting toggles *already-discovered* skills on/off — it does not register new ones. So putting evolving's per-phase skills in front of the model requires **staging** them into a discovery root the backend scans.

## Decision

A skill attaches to a phase **by location on disk**, with no config block. The shared, tracked tree is:

```
.evolving/skills/{scout,worker,gatekeeper}/<skill-name>/SKILL.md
```

Drop a skill under a phase folder and it applies to that phase — the directory structure *is* the contract, mirroring how `.evolving/prompts/<role>.md` already works. The folders are **created on demand**, not scaffolded by `evolving init`: the runtime gates on directory existence, so a skill works the moment it is added and a repo that uses no skills carries no empty skills tree. The how (file layout, the runtime seam, authoring) lives in [skills.md](../skills.md); this ADR records the choices.

Three consequences of the design:

- **No system-prompt injection, ever.** The orchestrator resolves the per-phase directory and hands it to the adapter as an absolute path (`AgentRunOptions.skillsDir`); each adapter *stages* it into the backend's discovery layout and points the backend there. `assembleSystemPrompt` is untouched.
- **Staging is per-invocation and outside the worktree.** Each adapter copies the phase's skills into a throwaway temp directory (removed in a `finally`/`teardown` after the run, and self-cleaned by `stageSkills` if population fails partway), never into the agent's working tree — so [ADR 028](./028-clean-managed-worktree-on-reset.md)'s clean-worktree invariant holds. Shared helper: `stageSkills(skillsDir, subdir)`.
  - **codex** → copy to `<temp>/skills/`, symlink the real codex home's entries (auth, config, caches) into `<temp>`, and run `codex exec` with `CODEX_HOME=<temp>` (Codex scans `$CODEX_HOME/skills`). **`HOME` is left untouched on purpose:** the Worker commits via the agent's shell and git reads the author identity from `~/.gitconfig`, so relocating `HOME` to a bare temp dir would break the commit with "Author identity unknown". Pinning only `CODEX_HOME` keeps git/ssh/toolchain config intact.
  - **claude** → copy to `<temp>/.claude/skills/` and pass `--add-dir <temp>`, which Claude scans for `.claude/skills/`. No env override; auth untouched.
- **Staging augments, it does not wipe.** A staged run still sees the backend's bundled skills and the user's other discovery roots; only one root is replaced. For codex, the temp `CODEX_HOME` shadows the user's `~/.codex/skills` (their installed codex skills) for the duration of the run — bundled skills and `$HOME/.agents/skills` still load. For claude, `--add-dir` is purely additive (the user's skills + evolving's). And when a phase has **no** evolving skills, `stageSkills` returns `null`, no env/flag is set, and the backend runs with its full normal skill set — it is never left "empty".
- **Only the three in-pipeline phases carry skills.** The off-pipeline Retrospector and PR-writer never receive a skills directory.

Skill scripts run under each backend's existing per-role sandbox — skills add no new trust surface.

## Alternatives considered

- **A `skills` config block listing skill names per phase.** Rejected in favor of pure directory convention: a config block duplicates what the filesystem already encodes (which skills exist, for which phase), and adds a parse/validate/keep-in-sync surface. Dropping a folder in is the whole interaction.
- **Inject skill bodies into the system prompt.** The thing we explicitly refused. Defeats progressive disclosure, taxes every cycle's context regardless of relevance, and entangles human-evolved role prompts with domain knowledge. Native loading exists precisely to avoid this.
- **One shared skills set for all phases.** Loses the per-phase scoping that motivated the feature — a Gatekeeper-review skill is noise to the Scout.
- **Register skills by absolute path via a per-run flag (no staging).** This was the *original* plan — and it was wrong on investigation. Neither CLI exposes such a flag: Codex's `skills.config` only enables/disables *already-discovered* skills, and Claude has no path-register flag. Staging into a discovery root is the only mechanism that works, so we do it (into a temp dir, not the worktree).
- **Stage into the worktree's own discovery root** (`<worktree>/.agents/skills` or `.claude/skills`). Works, but writes into the agent's working tree per phase — risks the diff classifier, a `git add -A` by the Worker, and the clean-worktree invariant. The per-invocation temp dir avoids all of that.

## Consequences

- New skills integrate with zero plumbing changes: author a `SKILL.md`, drop it in the phase folder, done.
- The Retrospector's separation of concerns is preserved — humans author skills (domain knowledge) just as humans evolve prompts (role behavior); agents evolve neither.
- **Both backends verified end-to-end** — codex-cli 0.138.0 and Claude Code v2.1.170. The staging path was validated three ways per backend: a deterministic "list your skills" probe (the staged skill appears in the model's catalog), the unit tests on `stageSkills` + each adapter's invocation, and a skip-if-absent e2e (`{codex,claude}-skills-smoke`) that stages a skill *outside the working tree* and asserts the model surfaces it. Until a skill is dropped in, `stageSkills` returns `null` and the adapters add nothing, so default runs are unaffected.
- **What would invalidate this:** a backend changing its discovery roots (Codex moving off `$HOME/.agents/skills`, or Claude changing `--add-dir` skill discovery). The e2es trip loudly; the fix is confined to the one adapter's staging call.
- **The original framing was wrong on every count.** This ADR initially claimed "native flag, no staging, Codex-only, Claude a no-op." Verification against the real CLIs corrected all of it: staging is required, it works, and on *both* backends. The lesson recorded here for the next reader: the CLIs' skill *config* surfaces (`skills.config`, `--add-dir`) are easy to mis-read as "load a skill from anywhere" — they aren't; only the discovery roots load skills.
