# 016. Random-suffixed worktree branches for parallel runs

**Status:** accepted — the optional human-readable `label` / `--label` selector described below was later removed (runs are now selected only by `--run <runId>`); the random-suffixed-runId identity model stands.

## Context

[ADR 004](./004-tagged-branches-for-parallel-runs.md) introduced parallel runs via user-named tags: branch `evolving/<run-tag>`, state under `.evolving/<tag>/`, lockfile keyed on tag. The user picked the tag at `evolving init --tag <name>` time. The default tag was `main` (so the common case was `evolving/main` + `.evolving/`).

That design pre-dated the worktree-sandbox redesign ([ADR 015](./015-worktree-sandbox-architecture.md)). Once each run has its own dedicated `git worktree` on its own branch — not just a logical tag — the user-supplied name becomes the wrong identifier:

1. **Naming friction.** Users have to invent a name before they know what the run is about. A run that started "explore caching" might end up dominated by test fixes; the original tag is now misleading. The cost of a bad name is small; the cumulative friction of asking for one every `init` isn't.
2. **Collision risk.** Two `evolving init` invocations from different shells (or scripts, or future tooling) racing for the same default tag both want the `evolving/main` branch. The user has to know to pick distinct tags up-front. This is a subtle bug factory.
3. **The label and the identifier should not be the same field.** A human-readable alias is genuinely useful (`evolving merge --label perf` reads better than `--run a3f2c1d8`). But the *identifier* — the thing that names the branch, the worktree directory, the run state directory, the lockfile — wants to be opaque, collision-free, and machine-generated.

The redesign separates the two concerns. The identifier is auto-generated; the label is optional, user-set, and decoupled from the on-disk paths.

## Decision

Each `evolving init` generates an 8-hex `runId` from `crypto.randomBytes(4)` (collision-retry up to a small bound via `mkdirSync(runDir, { flag: "wx" })`). The `runId` keys everything machine-facing:

- Branch: `evolving/<runId>`
- Worktree: `<userRepo>/.evolving/worktrees/<runId>/`
- Run state directory: `<userRepo>/.evolving/runs/<runId>/`
- Lockfile: `<userRepo>/.evolving/runs/<runId>/lock`

A separate **label** (optional, user-assigned, unique across active runs) provides the human-readable alias. `evolving init [--label <name>]` sets it at create time; `evolving label <runId> <name>` sets or clears it later. Every CLI command that operates on an existing run accepts either `--run <runId>` or `--label <name>`. When neither is passed and exactly one run exists, the command auto-resolves it; with multiple runs and no selector, the command lists the available runs and exits.

`--tag` is removed from every command. The shape of `evolving init` no longer requires the user to pick a name.

See [architecture.md §9](../architecture.md#9-cli-interface--onboarding) for the CLI surface and [specification.md §11](../specification.md) for the file layout.

## Alternatives considered

- **Keep `--tag` and add a separate `--label` on top.** Rejected: two user-facing string fields per run (the tag for the path, the label for display) where one will do. Strictly more friction without compensating value.
- **Use a sequential run number** (`run-001`, `run-002`). Rejected: requires the orchestrator to read the existing runs to pick the next number, which means it can race itself without a lock. Random suffixes have no such ordering dependency. The slight cost of less-readable identifiers is paid back by labels.
- **Use a content-based hash** (e.g., goal + timestamp). Rejected: brittle (a re-run of the same goal collides) and exposes information about the run in the path. Random is the right primitive here.
- **`crypto.randomUUID()`** (36 chars). Rejected: too long for paths and CLI output. 8 hex chars give 4 billion identifiers — collision space is enormous within a single repo.

## Consequences

**Easier:**
- `evolving init` runs without prompting for a name. Faster onboarding, fewer regrets.
- Two parallel `init`s in the same repo never collide; `mkdirSync(..., { flag: "wx" })` is the only synchronization needed.
- Labels are pure UX. Renaming, clearing, and reassigning a label is a one-line operation that touches no path on disk except the label file itself.
- Orphan cleanup is well-defined: a run dir with no live lock and no registered worktree is a crashed `init` artifact and gets reaped by `evolving list`.

**Harder:**
- The user types `--run a3f2c1d8` until they assign a label. Tab completion on shells doesn't help here. Mitigated by single-run auto-resolve and by `evolving label` being trivial.
- `git log --all` shows `evolving/a3f2c1d8`-style branches, less self-documenting than the old tag scheme. The label is shown in `evolving list` and `evolving merge`'s confirmation prompt; users don't typically read git refs directly.

**What would invalidate this:**
- If users in practice always immediately label every run (the random suffix is pure overhead), the model could collapse to "labels are the identifier" — but that re-introduces collisions and the naming-up-front friction. Unlikely to flip.

## Supersedes

[ADR 004](./004-tagged-branches-for-parallel-runs.md). The motivation for parallel runs (different goals, prompt variants, runtime backends on the same repo) carries over verbatim; only the keying scheme changes.
