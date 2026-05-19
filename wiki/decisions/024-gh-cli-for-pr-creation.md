# 024. Shell out to `gh pr create` rather than calling the GitHub REST API directly

**Status:** accepted

## Context

`evolving pr` needs to create a GitHub pull request after the PR Writer agent drafts the title and body. Two implementation paths exist: shell out to the `gh` CLI, or call the GitHub REST API directly from the orchestrator process.

## Decision

Shell out to `gh pr create` outside the per-run sandbox. The orchestrator spawns `gh` with `--base`, `--head`, `--title`, and `--body` and captures stdout for the PR URL.

## Alternatives considered

**GitHub REST API directly.** Would require the user to provide a GitHub Personal Access Token (or install a GitHub App), store it securely, and handle token scoping. The `gh` CLI already handles authentication, token refresh, SSH-key pairing, and organization-level PAT restrictions — reinventing that machinery would add significant complexity for no user benefit. The REST API also has a more complex PR-creation call (refs, labels, draft flag, reviewers) that the CLI abstracts.

**GitHub Actions / CI webhook.** Delegating PR creation to a CI step would require the user to set up a workflow; out of scope for the CLI tool's ambient-push model.

## Consequences

- Users must have `gh` installed and authenticated. Missing `gh` → `gh-missing` exit before any agent tokens are spent.
- `gh` is invoked **outside** the per-run ASRT sandbox — it needs network access and read access to `~/.config/gh/`. The sandbox confines agent subprocesses during the cycle loop; `evolving pr` is a user-invoked command, not an agent phase, so this is the correct boundary.
- The command is forward-compatible: any new `gh pr create` flag (draft, reviewer, label) can be surfaced via `prCommand` options without touching the underlying auth or URL-parsing logic.
- What would invalidate this: if `gh` is deprecated or the GitHub CLI authentication model changes significantly. At that point, migrating to the REST API (or a well-maintained SDK) would be the natural successor.
