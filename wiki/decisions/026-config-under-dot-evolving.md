# 026. Move the per-repo config under `.evolving/`

**Status:** accepted

## Context

Evolving writes a single per-repo config file holding the goal, runtime
selection, setup, safety, retrospect, and metrics blocks. Up to this point the
config lived at `<userRepoRoot>/evolving.config.json` while every other
evolving-owned artifact — `prompts/`, `runs/<runId>/`, `worktrees/<runId>/`,
`retrospectives/` — lived inside `.evolving/`. The asymmetry showed up in
three places: the repo root accumulated an evolving-namespace file that wasn't
co-located with the rest of evolving's footprint, `.gitignore` had to call out
each tracked vs. untracked path inside `.evolving/` to discriminate from the
root file, and tools in the ecosystem that look for "where does this tool
write?" (clawpatch's `.clawpatch/`, mise's `.mise.toml`, direnv's `.envrc`)
fell into two camps — single-folder or single-file — and we were straddling
them.

The trigger was an unrelated comparison: clawpatch keeps its entire footprint
under `.clawpatch/config.json` + `.clawpatch/project.json`. That convention is
worth adopting, not because clawpatch is authoritative, but because the
single-folder layout is what evolving was halfway to anyway.

## Decision

Move the per-repo config to `<userRepoRoot>/.evolving/config.json`. Everything
evolving writes now lives under `.evolving/`. The directory has two tracked
subpaths — `config.json` and `prompts/` — and three gitignored ones —
`runs/`, `worktrees/`, `retrospectives/`.

Clean break, no read-fallback shim. Evolving is pre-1.0 and the migration cost
for a stale checkout is one `evolving init`. Building a one-version fallback
would double the read-path code in `loadConfig` for a window measured in
weeks, with the only beneficiary being users who never re-ran init.

## Alternatives considered

**Keep the config at the repo root.** No code change, no migration. Rejected
because the rest of evolving's footprint is already under `.evolving/`; the
single root-level file was a vestige of the v0 layout when `.evolving/` did
not exist yet.

**Use `.evolving/evolving.config.json`.** Mirrors the old basename inside the
new directory. Rejected because the `.evolving/` prefix already namespaces the
file; `evolving.config.json` is redundant once you're inside `.evolving/`.

**Ship a read-fallback shim that accepts both paths for one release.** Lets
old checkouts continue to work without re-running init. Rejected per the
context above: evolving is pre-1.0 and the user explicitly opted into a clean
break to avoid carrying a deprecation path forward.

## Consequences

- `init` writes the config at `.evolving/config.json`; the existing
  `existsSync(configPath)` "refuse to overwrite" check works unchanged because
  the path is just a string.
- `run.ts`, `pr.ts`, and `retrospect.ts` load the config from the new path.
  No new branching — `loadConfig` is path-agnostic and the call sites pass
  the new literal.
- `.gitignore` is unchanged. It already enumerates `.evolving/runs/`,
  `.evolving/worktrees/`, and `.evolving/retrospectives/` rather than
  `.evolving/` wholesale, so adding `config.json` under `.evolving/` lands as
  a tracked file automatically.
- Existing checkouts that still have `evolving.config.json` at the root will
  fail `loadConfig` with the "not found" error and the standard `evolving init` hint. Re-running init regenerates the file in the new location.
- ADRs 005, 012, 015, and 019 mention `evolving.config.json` as the contract
  path in their original text. Those references are left as written — ADRs
  record decisions at a point in time. This ADR is the breadcrumb that
  explains the rename for anyone reading them later.

What would invalidate this: if a future version of the spec needs the config
to be a top-level file for tooling reasons we don't yet anticipate (e.g., a
schema-registry tool that only scans repo roots), the path moves back.
Mechanically symmetric to the current change.
