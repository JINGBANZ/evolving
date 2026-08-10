# Contributing to evolving

Thanks for taking the time to look. This document covers the bare minimum you need to set up a working tree, run the validation suite, and land a change.

## Code of conduct

Be kind and assume good faith. Treat code review as collaborative problem-solving, not adversarial gatekeeping. We don't yet ship a separate Code of Conduct file — common sense and the [Contributor Covenant](https://www.contributor-covenant.org/) spirit apply.

## Project orientation

Read these before opening a non-trivial PR:

1. [`README.md`](./README.md) — what evolving does and how a user runs it.
2. [`CLAUDE.md`](./CLAUDE.md) — the working rules that apply to everyone touching this repo (humans and agents). The most important ones:
   - Run `bun run gate` before pushing. Never pipe `bun test` through `tail` — the pipe swallows bun's exit code.
   - Keep `src/` and `wiki/` in sync at the contract level. If you change behavior the spec documents, update the spec in the same PR.
   - Fix root causes; don't patch symptoms.
   - Intermediate planning docs are scratch — never commit them.
3. [`wiki/`](./wiki/) — the project's living spec. Start at [`wiki/index.md`](./wiki/index.md), then [`wiki/status.md`](./wiki/status.md) (what is built right now, with file pointers) and [`wiki/specification.md`](./wiki/specification.md) (the contract).
4. [`wiki/CLAUDE.md`](./wiki/CLAUDE.md) — conventions for editing the wiki itself.

## Setup

```bash
git clone https://github.com/JINGBANZ/evolving.git
cd evolving
bun install
```

`bun install` triggers husky and wires up the pre-commit + pre-push hooks. If you skip `bun install` and commit directly, the hooks won't run and CI will catch problems later — save yourself the round-trip.

### System dependencies

The test suite exercises the real sandbox layer. You need:

- **Linux:** `apt install bubblewrap socat`. On Ubuntu 24.04+, bwrap also needs the unprivileged-userns AppArmor restriction relaxed — either the quick global toggle (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, what [CI](./.github/workflows/ci.yml) does on its throwaway runners) or, to keep your host hardened, a per-binary profile scoped to bwrap. Both, with the trade-offs, are in [`wiki/sandbox.md`](./wiki/sandbox.md#ubuntu-2404-apparmor-user-namespace-restriction).
- **macOS:** `sandbox-exec` is built in; no additional system package is required.
- **Windows:** not supported — use WSL2.

`bun install` supplies Evolving's pinned, platform-specific `ripgrep` binary; contributors
do not need a system-wide `rg`.

### Node and bun

- Node ≥ 20 (matches `engines.node` in `package.json`).
- Bun ≥ 1.3 (the `@types/bun` version is the floor reference).

## The validation flow

The single canonical pre-push check:

```bash
bun run gate
```

This runs, in order, `biome check`, `tsc --noEmit`, and the full `bun test` suite with the 95% per-file coverage threshold enforced by `bunfig.toml`. The pre-push husky hook runs the same suite — `gate` exists so you can mirror it locally without going through git.

Individual pieces if you need to iterate faster:

```bash
bun run check          # Biome lint + format check
bun run check:fix      # Auto-fix what Biome can fix
bun run typecheck      # tsc --noEmit
bun test               # full test suite, includes 95% per-file coverage
bun test tests/unit    # unit only
bun test tests/integration   # integration only
bun test tests/e2e     # e2e (most are gated by EVOLVING_E2E=1)
```

**Do not** wrap `bun test` in `| tail -N`. The pipe replaces bun's exit code with tail's, so a coverage-threshold failure silently shows up as "all green." If you want a shorter view: `bun test 2>&1; echo "exit=$?"`.

## Code style

[Biome](https://biomejs.dev/) handles formatting and linting. Config lives in `biome.json` (2-space indent, 100-column lines).

```bash
bun run check:fix
```

There's no separate `prettier` or `eslint` — Biome is the single source of truth.

## Pull request workflow

1. **Fork**, branch from `main`. Branch naming is free-form.
2. **Make the change**, with tests. New code is held to the same 95% per-file coverage floor as the rest of the repo.
3. **Run `bun run gate`** locally. It must pass cleanly.
4. **Update the wiki** if your change touches anything the spec documents (agent outputs, log entries, CLI surface, tools, runtime guarantees). The rule from `CLAUDE.md`: `src/` must never contradict the wiki at the contract level. Pure internal helpers and performance tweaks don't need a wiki edit.
5. **Open a PR.** Describe what changed and why, not how — the diff shows how. If the change is non-obvious, link the relevant wiki section or ADR.
6. **CI runs the same gate** plus a build verification on every PR. Green CI is required before merge.

Write [Conventional Commit](https://www.conventionalcommits.org/) messages (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:`, `ci:`, optionally scoped like `feat(cli):`). They're not just style — they drive versioning and the changelog (see [Releasing](#releasing)).

## Releasing

Releases are automated with [release-please](https://github.com/googleapis/release-please-action); the rationale is in [ADR 031](./wiki/decisions/031-release-please-automation.md). You never bump a version or push a tag by hand.

**How it works:**

1. Every push to `main` updates a standing **Release PR** titled like `chore(main): release X.Y.Z`. release-please reads the Conventional Commits since the last release and recomputes the next version and `CHANGELOG.md`. **While the project is pre-1.0** (`bump-patch-for-minor-pre-major` + `bump-minor-pre-major` in `release-please-config.json`): `fix:` and `feat:` both bump **patch** (`0.1.0 → 0.1.1`), and a breaking change (`feat!:` / `BREAKING CHANGE:` footer) bumps **minor** (`0.1.0 → 0.2.0`); `1.0.0` only happens when you deliberately raise it. After 1.0 the standard `fix→patch`, `feat→minor`, `breaking→major` ladder applies. `refactor`/`docs`/`chore`/`test`/`ci`/`build`/`style` commits neither bump the version nor appear in the changelog — release-please hides them by default, so a Release PR won't visibly change until a `feat:`/`fix:` lands (the commits are still part of whatever release ships).
2. Commits **accumulate** into that one PR — it's a live preview of the next release. There's no PR per commit, and nothing publishes until you act.
3. **To cut a release, merge the Release PR.** That is the *only* release path. Merging it tags the commit, creates the GitHub Release, runs the full `gate` on that exact commit, and — only if green — publishes to npm via Trusted Publishing (OIDC, no token secret). A red commit cannot be published.

So the release decision is just "merge the Release PR when the accumulated changes are worth shipping." Everything downstream is automatic.

## When to write an ADR

[`wiki/decisions/`](./wiki/decisions/) holds Architecture Decision Records — short notes explaining *why* a non-obvious choice was made. Write one when your change makes a design decision a future reader could reasonably second-guess (e.g., "why this approach instead of X?"). The format and trigger rules live in [`wiki/decisions/README.md`](./wiki/decisions/README.md).

Core wiki pages describe *what the system is*; ADRs describe *why we picked this over the alternatives*. Don't bury rationale in core pages; don't use ADRs as primary documentation.

## What not to commit

- **Intermediate planning/scratch docs.** Anything you wrote to think through a problem — under `docs/plans/`, `docs/superpowers/`, or anywhere else — gets deleted before the PR lands. Durable content gets extracted into the wiki (per [`wiki/CLAUDE.md`](./wiki/CLAUDE.md)) and the scratch file is discarded. The repo's durable record is `wiki/` + git history.
- **`.env`**, `.evolving/runs/`, generated coverage output, and any other entries in `.gitignore`.
- **`CLAUDE.md` edits driven by a single session's preferences.** Treat it as the project's rule sheet, not a notepad.

## Reporting bugs and proposing features

- **Bugs:** open a [GitHub Issue](https://github.com/JINGBANZ/evolving/issues) with a reproducer, the command you ran, and the relevant log excerpt from `.evolving/runs/<runId>/log.jsonl`. Cycle outcomes (`keep`/`discard`/`crash`/`idle`) shown by `evolving history --run <runId>` — including its sandbox-violations column — are usually the most useful signal.
- **Features:** open an issue first to discuss before writing code, especially anything that touches the agent contract, the runtime interface, or the sandbox layer.

## Security

Do not file security reports as public GitHub issues. See [`SECURITY.md`](./SECURITY.md) for the private reporting channel.
