# 008. Evolving ships as a CLI-only ESM npm package targeting Node ≥20

**Status:** accepted

> See [architecture.md §9](../architecture.md#9-cli-interface--onboarding) for the distribution model. This ADR records why we picked this shape.

## Context

The spec already assumes Evolving is an npm package — [architecture.md §9](../architecture.md#9-cli-interface--onboarding) uses `npx evolving init` / `npx evolving run` as the primary surface. The package needs an explicit shape: module system, Node baseline, entry points, build pipeline, publish flow.

The blocking choice is whether the package exposes a programmatic library entry (`import { runCycle } from "evolving"`) in addition to the CLI. Dual-entry is standard for "give consumers both surfaces" projects. The cost is API-surface commitment: every exported symbol becomes a semver-visible promise, and internal refactors that rename or restructure exported types become breaking changes.

No concrete downstream consumer has asked for programmatic access. The root `CLAUDE.md` working rules require avoiding abstractions beyond what the task requires; a library surface would be speculative.

## Decision

v1 ships as a **CLI-only ESM package**, unscoped name `evolving`, targeting Node ≥20, built with `tsc`, and published from CI via release-please (see [ADR 031](./031-release-please-automation.md)).

Internal architecture keeps its clean interfaces (`AgentRuntime`, tool contract, schemas). Those are public to `src/`, not to consumers.

## Alternatives considered

- **Dual-entry (CLI + library) from day one.** Rejected: no concrete consumer, speculative API commitment. Adding an `exports` entry in a future minor version is non-breaking — this decision is cheap to reverse on demand.
- **Dual-publish (ESM + CJS).** Rejected: doubles the build surface for no real consumer benefit. Every dependency in this stack (Claude Agent SDK, Zod, MCP) is ESM-native. Node 20+ consumes ESM cleanly.
- **Scoped package name (`@forrestzjb/evolving`, `@evolving/cli`).** Rejected: `npx @scope/pkg` does not resolve to a top-level `evolving` command. The unscoped name was available; claiming it keeps the CLI UX identical to what [architecture.md §9](../architecture.md#9-cli-interface--onboarding) documents.
- **Bundler (tsup, esbuild, rollup) from day one.** Deferred: `tsc` is sufficient while the package has no asset-copy step and a small dep graph. Switch when prompt-file bundling or runtime dep minimization becomes necessary.

## Consequences

**Easier:**
- Smaller public API surface; internal refactors do not break downstream.
- Single build command (`tsc`). No bundler config.
- One entry point for consumers — `npx evolving <cmd>`.

**Harder:**
- Consumers who want to embed the orchestrator in their own tooling must shell out to the CLI.
- When bundling prompts as assets becomes necessary, `tsc` alone does not copy non-TS files. Plan to add a small copy step or switch to a bundler at that point.
- ESM-only locks out consumers on projects stuck on CJS. Acceptable — the target user is running `npx evolving`, not `require("evolving")`.

**What would invalidate this:**
- A concrete request for programmatic access (e.g., a downstream tool that wants to invoke cycles from its own dashboard). Add `src/index.ts` with a targeted export surface and publish under a minor version bump.
- Dependency count or tarball size growing to where `npm install evolving` becomes onerous. Switch from `tsc` to a bundler (tsup) and inline safely-bundleable deps.
