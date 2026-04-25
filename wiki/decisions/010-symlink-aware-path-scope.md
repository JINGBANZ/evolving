# 010. Path-scope check is symlink-aware via `realpath`, not lexical-only

**Status:** accepted

> See [specification.md §10](../specification.md#enforcement-model) (the "Path stays inside `cwd`" row) for the invariant this ADR defends.

## Context

Spec §10 declares "Path stays inside `cwd`" as a layer-1 framework-disallowed invariant — `readFile`, `listFiles`, `writeFile` reject any path that resolves outside the configured working directory. The natural implementation is `path.resolve(cwd, input)` followed by a prefix check against `resolve(cwd)`.

That is purely **lexical**: it collapses `..` segments but does not follow symlinks. A symlink inside the repo pointing at `/etc` (or `~/.ssh`) resolves to itself lexically — `<cwd>/escape` starts with `<cwd>/`, so the check passes — and then the underlying `fsReadFile`/`readdir` happily follows the symlink and reads the target. The invariant exists precisely to prevent that exfiltration; a lexical-only check would be a layer-1 bypass.

## Decision

`resolveInsideCwd(input, cwd)` is two-stage:

1. **Lexical** — `resolve(cwd, input)` and prefix-check. Catches `..` traversal cheaply.
2. **Symlink-aware** — if the entity exists, `realpath(absolute)` and `realpath(cwd)` and re-check the prefix. An in-repo symlink that escapes is now caught by the second stage.

Non-existent paths (e.g. `readFile` on a missing file, `writeFile` creating new content) skip the second stage — `realpath` would error. The lexical check stands; the underlying operation surfaces the absent-path error itself.

## Alternatives considered

- **Lexical-only.** Rejected: leaks against in-repo symlinks pointing outside cwd. The invariant is layer-1; a known bypass at the framework layer is unacceptable.
- **Forbid all symlinks under `cwd`.** Rejected: many legitimate repos use symlinks (monorepo workspace links, `node_modules/.bin`, etc.). A blanket ban would force tool divergence per project.
- **Realpath only on first call, cache the result.** Rejected: layout can change mid-run (`node_modules` re-install, agent itself creating symlinks via `writeFile`). Caching would break the invariant under exactly the conditions the agent operates in.

## Consequences

**Easier:**
- The §10 invariant holds against in-repo symlinks; agents cannot exfiltrate via a hand-crafted symlink even if the toolchain creates one.
- One shared helper (`src/tool/path-scope.ts`) — every path-using tool reads from a single source of truth, so divergence between `readFile` and `writeFile` (the highest-stakes pair) is structurally impossible.

**Harder:**
- One additional `realpath()` call per tool invocation that hits an existing path. Negligible compared to the `read`/`spawn` it precedes.
- Behavior on non-existent paths is asymmetric (lexical-only). Acceptable because `writeFile` will get a parent-dir realpath check when it lands; that is the only tool where the create-new case matters.

**What would invalidate this:**
- If `realpath` cost shows up in a profile (unlikely — single syscall vs. tool work measured in milliseconds), revisit caching with explicit invalidation. Until then, correctness over micro-optimization.
- If a future tool needs to create a symlink that points outside `cwd` for legitimate reasons, that tool defines its own scope rules and an ADR records why this one no longer applies.
