# 031. Automated releases via release-please + gated OIDC publish

**Status:** accepted

## Context

[ADR 008](./008-npm-package-shape.md) chose a single CLI-only npm package and left releases as a manual step. The first release (`v0.1.0`) was cut by hand: bump `package.json`, push a `v*` tag, and let a tag-triggered workflow publish via npm Trusted Publishing (OIDC).

That manual flow has three standing problems. The version lives in two places (`package.json` and the git tag) and can drift — the old workflow needed a hand-rolled guard step that failed the publish on a mismatch. There is no changelog: a bare `v0.1.0` tag carries no notes. And the human decides version bumps by eye, even though every commit already follows Conventional Commits (`feat:`, `fix:`, `refactor:`…), which is exactly the signal an automated tool consumes.

## Decision

Releases are automated with [release-please](https://github.com/googleapis/release-please-action) in manifest mode (`release-please-config.json` + `.release-please-manifest.json`). On every push to `main` it maintains one standing **Release PR** that recomputes the next version and `CHANGELOG.md` from Conventional Commits. **Merging that Release PR is the only way to release** — it creates the tag + GitHub Release and publishes to npm. Operational details (job layout, config files, contributor steps) live in [`CONTRIBUTING.md` → Releasing](../../CONTRIBUTING.md#releasing).

Two choices are load-bearing and would otherwise be reasonable to question:

- **The gate guards the publish, not the Release PR.** `release-please` runs ungated on every push (it only reads commits and updates a preview — nothing ships). The full sandboxed gate runs only on the push that *merges* the Release PR, re-validating the exact tagged commit immediately before `npm publish`. Gating the metadata PR behind the suite would freeze the changelog/version preview whenever `main` is transiently red and inherit test flakiness, for no safety gain — the irreversible step is the publish, so that is what the gate protects.
- **One workflow, not two.** Release-please and publish live in the same `release.yml`, with publish keyed on the action's `release_created` output. A GitHub Release created by the default `GITHUB_TOKEN` does **not** trigger a separate `on: release` workflow (GitHub's recursion guard), so a two-workflow split would silently never publish unless wired with a PAT/App token. The single-workflow gated-job form needs no credential for publishing itself (the App token below is only for getting CI onto the Release PR).

`ci.yml` runs the gate on every PR *and* every push to `main`, so a direct push that skips the PR flow is still validated; the release-time `gate` job then re-runs it on the exact tagged commit immediately before the irreversible publish. The two are deliberately separate — publish depends only on its own in-run gate, never on `ci.yml` across workflows.

Because a required `check` status gates merges to `main`, release-please authenticates with a **short-lived GitHub App installation token** (minted per-run via `actions/create-github-app-token`), not the default `GITHUB_TOKEN`. A `GITHUB_TOKEN`-authored PR cannot trigger `ci.yml`, so the required check would never report and the Release PR would be permanently unmergeable; an app-authored PR triggers CI normally. The App token is preferred over a PAT — it is installation-scoped, not tied to a personal account, and auto-revokes at job end (this is the only path that needs a credential; the *publish* still runs tokenless via OIDC). Tags use the plain `vX.Y.Z` form (`include-component-in-tag: false`) to match the pre-existing `v0.1.0`, not release-please's default component-prefixed `evolving-vX.Y.Z`.

## Alternatives considered

- **Keep manual `npm version` + tag push.** The floor, not the ceiling: still two-places-for-the-version, still no changelog, still a human guessing the bump. Rejected once Conventional Commits made automation free.
- **semantic-release.** Fully automatic on every qualifying push to `main`, with no human gate on *when* to release. Fights the repo's intentional, milestone-reviewed style; release-please gives the same automation behind a merge gate.
- **Changesets.** Built around per-package `.changeset/*.md` files authored by hand — its value is monorepo coordination and intent capture. For one unscoped package whose intent already lives in commit messages, it is redundant double-entry.
- **Two workflows (release-please → `on: release` publish) with a token to bridge them.** Works, but adds a credential to the *publish* path to solve a problem the single-workflow form doesn't have (publish stays tokenless via OIDC). Rejected. (Getting CI onto the Release PR is a separate concern, handled inside the single workflow with the App token.)
- **A PAT instead of the GitHub App token for release-please.** Simpler (one secret, what the release-please README documents) but a long-lived credential tied to a personal account. The App token is installation-scoped and short-lived, so it's preferred for the long term.

## Consequences

- The version can no longer drift: release-please writes `package.json`, the manifest, the tag, and the changelog from one source. The old tag-mismatch guard is deleted.
- Every release carries a generated `CHANGELOG.md` and GitHub Release; release cadence is human-controlled (merge the PR when ready), not per-push.
- The npm Trusted Publisher binding is to the workflow **filename** `release.yml`; restructuring its contents is safe, renaming the file would break publishing until the npm config is updated.
- Publishing requires Node ≥ 22.14 and npm ≥ 11.5.1 (the publish job pins Node 22 and upgrades npm); provenance is automatic under OIDC and also requested explicitly.
- The build runs exactly once, in the publish job (`bun run build` before `npm publish`). `prepublishOnly` is dropped, so there is no second implicit build at pack time — the workflow owns the single build.
- `ci.yml` gates every PR and every push to `main`, so direct pushes (which skip the PR flow) are caught at push time rather than surfacing only when a release is cut. Merges are gated twice (PR + push), and the release-time gate re-checks the tagged commit once more before publish — a deliberate final check on the irreversible step, not redundant waste.
- The first auto-changelog was bootstrapped with a one-time `bootstrap-sha` (limiting it to commits after `v0.1.0`), removed once the first release-please PR merged since release-please ignores it thereafter.
- Release-please depends on a GitHub App being installed on the repo (App ID in the `RELEASE_PLEASE_APP_ID` variable, private key in the `RELEASE_PLEASE_APP_PRIVATE_KEY` secret). If the App is removed or its key rotated out, the Release PR reverts to `GITHUB_TOKEN` authorship and the required check stops reporting — releases silently stall.
- This is invalidated if the package becomes a monorepo (Changesets territory).
