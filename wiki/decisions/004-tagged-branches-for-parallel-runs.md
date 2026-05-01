# 004. Tagged branch naming (`evolving/<run-tag>`) for parallel runs

**Status:** superseded by [016](./016-random-suffixed-runs.md)

## Context

The original spec assumed a single `evolving` branch per repository. "Multiple concurrent evolution streams" was listed as a v1 non-goal. The lockfile (`.evolving/lock`) ensured only one orchestrator process per repo.

Three real use cases want parallel runs on the same repo:

1. **Different goals.** A user wants one stream optimizing for performance and another for accessibility, on the same codebase.
2. **Different prompt variants.** A user is iterating on Scout prompt changes (via Retrospector suggestions) and wants A/B comparison.
3. **Different runtime backends.** When v2 ships multi-provider runtimes, comparing model behavior on identical starting state requires parallel branches.

The cost of making this work is small: branch naming convention + a tag-keyed lockfile. The cost of *not* making it work is forcing users to clone the repo per stream, which fragments their working set and makes merging back painful.

## Decision

Branches follow the convention **`evolving/<run-tag>`**, with default `evolving/main`. Per-tag state (lockfile, log, prompts, retrospectives) is namespaced under `.evolving/<tag>/`, except the default tag which lives flat under `.evolving/` to keep the common case uncluttered. Multiple tags can run concurrently in the same repo; tags do not share state.

The orchestrator never touches the user's main branch on its own — `evolving merge --tag <name>` is the explicit merge surface.

See [specification.md §9](../specification.md#9-concurrency--locking) for locking, [§11](../specification.md#11-init-phase-details) for the per-tag file layout, and [architecture.md §9](../architecture.md#9-cli-interface--onboarding) for the CLI `--tag` flag behavior.

## Alternatives considered

- **Multiple repo clones, one stream per clone.** Rejected: heavy on disk; divergent histories; merging back across clones requires the user to manage remotes. Loses the "one project, many experiments" framing.
- **Git worktrees instead of branches.** Worktrees would isolate the working directory per stream, but add UX complexity (users have to navigate `cd`s between worktree paths). Branches are sufficient because the orchestrator's checkpoint/reset model already isolates per-cycle state.
- **Single branch, namespaced by commit-message prefix.** Rejected: collapses the streams into one history, defeating the purpose of independent comparison.
- **Defer until v2.** Rejected: the cost of doing it now is small; the cost of retrofitting it after users build tooling around the single-branch assumption is large.

## Consequences

**Easier:**
- Removes "multiple concurrent evolution streams" from non-goals.
- Enables A/B prompt experiments and goal-parallel exploration.
- Tag in the branch name is self-documenting in `git log` and `git branch -a`.

**Harder:**
- `evolving history` cross-tag becomes a future request (e.g., `--all-tags` to compare keep-rates). Out of scope for now.
- Merging multiple tags back to main can produce conflicting changes. The user resolves these manually — same model as any branch merge — but it's a real workflow consideration. The deferred `evolving finalize` (architecture.md §11) eventually helps here by producing PR-shaped units per tag.

Note: evolving is pre-release and has no existing single-`evolving`-branch projects to migrate. If any predate the convention at ship time, a one-time migration (detect legacy branch, prompt to rename to `evolving/main`) will be added to `init`/`run`.

**What would invalidate this:**
- If users in practice always run a single tag and never use the parallelism, the namespacing becomes pure ceremony. Unlikely but worth measuring once usage patterns surface.
