# 009. Quality gates: Biome + Husky + lint-staged + Bun test, 95% coverage floor

**Status:** accepted

## Context

Evolving is a deterministic substrate that an agentic system depends on. A regression in the schema layer or diff classifier corrupts every cycle that follows it; a regression in the tool layer breaks orchestrator safety. The cost of a silent quality slip is high, and most of it is invisible until many cycles later.

We needed a quality regime that:

- runs cheaply enough to fire on every commit (so problems surface immediately, not at PR time);
- enforces a coverage floor that's high enough to catch real regressions but achievable on impure code (e.g., the git plumbing helper);
- catches lint errors and formatting drift uniformly across `src/` and `tests/`;
- mirrors locally and in CI so a green branch on a developer's laptop also passes CI;
- avoids dev-tool sprawl — one tool per concern, not three.

## Decision

The toolchain is:

- **[Biome](https://biomejs.dev) v2** — format + lint, single binary, single config (`biome.json`). Recommended ruleset enabled, plus explicit error-level denies for `noExplicitAny`, `noUnusedImports`, `noUnusedVariables`, `useImportType`, `useConst`. VCS integration on (`useIgnoreFile: true`).
- **[Husky](https://typicode.github.io/husky) v9** — git hook installer, no bash boilerplate.
- **[lint-staged](https://github.com/lint-staged/lint-staged) v16** — runs `biome check --write --no-errors-on-unmatched` against staged files only.
- **[Bun](https://bun.sh) test** — runner + coverage in one. Threshold (95% lines/functions/statements project-wide) is set in `bunfig.toml`.
- **GitHub Actions** — CI mirrors local: install (frozen lockfile), `biome ci`, typecheck, test, build.

Hooks are split by speed:

- **`.husky/pre-commit`** runs `lint-staged` (fast, scoped to staged files) + `bun run typecheck` (fast, ~1 s on this size of repo). Fires every commit.
- **`.husky/pre-push`** runs `bun test` (slower, includes coverage). Fires only when pushing.

The split keeps per-commit feedback under a couple of seconds — fast enough that developers don't reach for `--no-verify`. The full test suite runs at the push boundary instead.

## Alternatives considered

- **ESLint + Prettier instead of Biome.** More plugins available, but two tools, four configs (eslint, prettier, ignores per tool), and noticeably slower. Biome is the right default for a fresh TS project.
- **lefthook instead of Husky.** Faster but less familiar; Husky v9's `core.hooksPath`-based shim has no bash boilerplate and is the canonical choice in TS projects.
- **Coverage enforcement in pre-commit.** Running the full suite every commit is slow and pushes developers to bypass hooks. Splitting fast checks (commit) from slow checks (push) is standard modern practice.
- **Per-directory coverage thresholds (e.g., 100% on `src/schema/`, 90% on `src/git/`).** Bun does not support this natively; settled on a single 95% project-wide floor, with `src/cli.ts` excluded via `coveragePathIgnorePatterns` because it's a thin entry stub covered later by end-to-end tests.
- **TypeScript Project References** instead of the `tsconfig.json` + `tsconfig.test.json` split. The split is simpler at this size; revisit if `src/` grows past ~30 files or splits into independently-buildable subpackages.

## Consequences

**Easier:**

- Format/lint failures show up at commit, before they hit a PR or CI.
- Coverage gate is unambiguous — one number, project-wide, no per-directory negotiation.
- Onboarding a new contributor: `bun install` wires the hooks via `prepare`; the first commit they write either passes the gates or tells them what to fix.
- Snapshot tests on `z.toJSONSchema(...)` exports give a tripwire for inadvertent Zod-version-introduced shape changes.

**Harder:**

- Adding a file that's intentionally untested (e.g., a new CLI entry stub) requires updating `coveragePathIgnorePatterns`, not silently dropping the coverage floor.
- Biome's recommended ruleset can flag idioms common in older TS code (e.g., non-null assertions). Tests that use `array.find(...)!` patterns either need explicit guards or a per-test override — see `must<T>(value, msg)` helper in `tests/git/diff-summary.test.ts` for the pattern we use.

**What would invalidate this:**

- If 95% becomes a ceiling rather than a floor (people gaming the metric instead of writing real tests), the threshold is the wrong instrument; tighten review or add mutation testing on a slower cadence.
- If pre-commit latency exceeds ~3 seconds on this repo's size, revisit the typecheck step (project references, incremental compilation, or moving it to pre-push).
