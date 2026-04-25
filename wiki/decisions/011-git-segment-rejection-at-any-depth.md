# 011. `.git/` mutation block matches any path segment, not just the top level

**Status:** accepted

> See [specification.md §10](../specification.md#enforcement-model) (the "Path stays inside `cwd`" + writeFile/deleteFile rows) for the invariant this ADR reinforces.

## Context

Spec §10 layer-1 lists "`writeFile` refusing `.git/`" as a framework-disallowed invariant. The natural reading is "the project's own `.git/` directory at the repo root." But repos in the wild routinely contain *other* `.git` directories: vendored submodules under `vendor/`, fixtures under `tests/`, monorepo packages with their own initialized git histories. Each of those is repository metadata for *some* git, and corrupting it is just as irrecoverable as corrupting the project's own.

The first implementation matched only the leading segment (`rel === ".git" || rel.startsWith(".git/")`). A vendored repo at `vendor/foo/.git/HEAD` would slip through — passing the layer-1 check, then likely passing extension and protected-path checks too if the agent picks plausible-looking paths.

## Decision

`mutation-policy.ts`'s `.git/` check splits the cwd-relative path on `/` and rejects if any segment is exactly `.git`. So:

- `.git/HEAD` → reject (project root)
- `vendor/foo/.git/HEAD` → reject (vendored repo)
- `.gitignore` → accept (single segment, `.git` is a substring not a segment)
- `git/something` → accept (no `.git` segment at all)

## Alternatives considered

- **Top-level only.** Rejected: leaks against vendored / nested repos. The risk-reward is asymmetric — the cost of refusing one legitimate write into a vendored `.git/` is "agent picks a different file"; the cost of one slipped corruption is "vendored history irrecoverable."
- **Walk the directory tree to find `.git` markers and reject anything under them.** Rejected: requires filesystem traversal at every mutation, and it would still produce identical answers in normal repos. Pure-string segment match has the same correctness with none of the cost.
- **Treat the project's own `.git/` as layer-1 and vendored ones as layer-2 (configurable opt-in).** Rejected: the layer-1 / layer-2 split in spec §10 is about *who can override*. There is no scenario where the agent legitimately needs to mutate any `.git/` — vendored or otherwise. A configurable opt-in adds surface area for no real use case.

## Consequences

**Easier:**
- Vendored / nested repos are protected without any per-project config.
- The check stays pure-string, no fs traversal cost on the hot path.

**Harder:**
- A path like `path/to/some.git/file` (where `some.git` is a single segment ending in `.git`) is unaffected — only an exact `.git` segment trips it. This is correct behavior, but the asymmetry between substring and segment matching is worth understanding for anyone reading the rule.
- An agent that *wants* to write a `.gitignore` inside a directory called `.git` (vanishingly unlikely) cannot. Acceptable.

**What would invalidate this:**
- A real use case for legitimate `.git/` mutation appears (e.g. an agent intentionally manipulating git internals as part of its task). Until then, "no `.git/` writes, ever, anywhere in the tree" is the right default.
