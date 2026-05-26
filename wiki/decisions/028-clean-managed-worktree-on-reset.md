# 028. Clean the managed worktree at preflight so every cycle starts pristine

**Status:** accepted

## Context

A run iterated the evolving repo itself. Cycle 13 was kept, but its CI failed: the commit added `import { assertGitError } from "./assert-git-error.js"` to three files while `src/git/assert-git-error.ts` was never in the commit. The helper existed only as an untracked file in the run worktree, so the local gate (which tests the on-disk tree) passed while CI (a clean checkout of the commit) failed `tsc`.

The reflog showed how the untracked file was born: cycle 11 was tasked to *create* `assert-git-error.ts`, its Worker stalled mid-phase, and the crash reset ran `git reset --hard` — which restores tracked files but, by deliberate design (§6, protecting the user's scratch), leaves untracked ones. The orphan survived. Cycles 12 and 13's Scouts then saw it on disk and described it as *"the existing helper"*, so it was never listed in `task.where` to be staged.

Two mechanisms then conspired:

1. **Scout hallucination.** An orphan on disk makes a Scout believe a file already exists, so the task never creates or stages it.
2. **The `preWorkerDirty` exemption.** The post-commit cleanliness check exempted any path already dirty before the Worker ran, to avoid blaming a Worker for pre-existing dirt. The orphan was pre-existing, so it was exempted — and the commit that imported it was kept.

The root cause is a missing invariant: nothing guaranteed the disposable run worktree was pristine across cycle boundaries, so untracked Worker writes accumulated. The §6 "reset never cleans" rule is correct for the *user's* checkout but was misapplied to the managed worktree, which holds no user scratch — every untracked file there is agent residue.

For contrast, OpenAI's Codex CLI never infers what changed from git state: its `apply_patch` tool tracks explicit per-file `create`/`update`/`delete` operations, and its rewind reverts only the edits it knows it applied. The lesson is the same either way — don't trust an agent's `git add`; either track writes deterministically (Codex) or guarantee a known-clean baseline so git-state diffing is exact (this decision).

## Decision

Pair the **preflight** reset with a clean, gated to the managed worktree. `cleanWorktree` runs `git clean -fd` (no `-x`, so `.gitignore` is honored — `node_modules/`, `coverage/`, `.evolving/` survive); the orchestrator's `cleanIfWorktree` calls it only when `worktreeRoot` + `runId` are set, never against a user's own checkout. Because it runs at cycle *start*, it is a single chokepoint that gives every cycle a pristine tree regardless of how the previous one ended — keep, discard, crash, or idle. An orphan is wiped before the Scout can mistake it for an existing file or a later commit can import it; if a Worker then re-creates and under-stages it, it shows up as *new* dirt and the existing post-commit assertion (unchanged: flag paths dirty after the commit that weren't dirty before) catches it.

This deliberately does not try to keep the tree clean *within* a cycle. Post-work test and metric commands run after the commit and may write untracked files; on a keep or discard those linger until the next preflight wipes them. That is fine — they are not part of the commit, and the next cycle starts clean regardless. See [specification.md §6](../specification.md#6-orchestrator-pseudocode).

## Alternatives considered

- **Clean only on the crash/discard reset paths, not preflight.** Rejected: it misses the keep path. Post-work tests run *after* the post-commit check, so a keep can leave untracked residue that no exit-path clean catches; cleaning at cycle start covers keep, discard, crash, and idle uniformly with one call site. "Clean on every exit path" is the error-prone shape that lets a path slip through.
- **Also force-flag untracked files at the post-commit check (never exempt `??`).** Rejected: redundant once the preflight clean guarantees a pristine baseline (a Worker's under-staged *new* file is already caught as new dirt), and it false-crashes when a project's setup or baseline-test command emits an untracked, non-gitignored file — which the preflight clean otherwise just wipes next cycle.
- **Switch the Worker to `git add .`.** Rejected: it would have masked *this* bug by sweeping the orphan into the commit, but it defeats the Gatekeeper's scope-creep check (which judges the commit against `task.where`) and still trusts the agent's git discipline.

## Consequences

**Easier / better:**
- The reported failure class — a kept commit referencing a file absent from the commit — cannot recur: every cycle starts from a pristine tree, so no orphan survives to be imported or to fool the Scout.
- One chokepoint, one mental model: "each cycle begins by resetting *and* cleaning the worktree to the checkpoint." No per-outcome cleanup to keep in sync.
- The post-commit assertion stays simple (flag new dirt only) and never false-crashes on a test command's untracked output.

**Harder / sharper edges:**
- `cleanWorktree` must stay gated to the managed worktree. Running it against the user's own checkout would destroy their scratch — the exact thing §6 protects.
- A file a caller legitimately needs in the worktree must be tracked or gitignored (as in a real project); a bare untracked file planted before a cycle will be wiped. This surfaced in the test harness, which now commits its fixtures / gitignores its counter file.

**What would invalidate this:**
- If runs ever operated directly on the user's checkout as the production shape (no managed worktree), the clean could not run and the invariant would need a different mechanism that respects user scratch.
