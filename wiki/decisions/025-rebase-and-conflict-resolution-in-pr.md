# 025. Rebase + LLM-driven conflict resolution inside `evolving pr`

**Status:** accepted

## Context

`evolving pr` opens a pull request from a run branch (`evolving/<runId>`) that has been accumulating kept-cycle commits while the user's `main` (or other base) has continued to move forward. Without a refresh step, the PR is opened against a stale base — any change in `origin/<base>` that touches the same files as the run shows up as a merge conflict on GitHub. The user's recourse is to rebase and re-push manually, which defeats the point of an automated PR command.

Two questions to resolve:

1. **Should the rebase happen at all?** Yes — the issue described above is a real cause of friction.
2. **Who handles conflict resolution?** A deterministic `git rebase` works for clean cases but bails on conflicts. The user explicitly wanted the agent backend (claude-code / codex / ai-sdk) to attempt conflict resolution before the command gives up, because the agent has enough context to merge most semantic conflicts sensibly.

## Decision

`evolving pr` runs `git fetch origin <base>` and `git rebase origin/<base>` deterministically in TypeScript before invoking the PR Writer. Conflicts are handed to a **one-shot conflict-resolver agent invocation** that reuses the Worker role's sandbox / toolset via a direct `runtime.run(..., role: "worker", ...)` call with a dedicated system prompt (`CONFLICT_RESOLVER_PROMPT_DEFAULT`). The orchestrator verifies the agent's effects on the filesystem (no residual conflict markers) before staging the files and running `git rebase --continue`. Any unresolvable state (residual markers, agent failure, abort, iteration cap) triggers `git rebase --abort` so the worktree is left in its pre-rebase state.

Concretely (see [§15](../specification.md#15-evolving-pr-flow) for the full procedure):

- TS owns network and credentialed git operations: `git fetch origin <base>`, `git push --force-with-lease`, and the eventual `gh pr create`.
- TS owns rebase state transitions: starting the rebase, calling `--continue`, calling `--abort` on any failure.
- The agent owns only file edits inside the listed conflict files. Its prompt forbids running git.
- A new `conflict-resolver.md` prompt file is scaffolded by `evolving init` so humans can customize the resolution discipline; it lives alongside the five role prompts but is not an `AgentRole` — at runtime it's loaded as a free-form system prompt and the agent run is dispatched under `role: "worker"`.

## Alternatives considered

**Deterministic rebase only; abort on conflict.** Smallest possible change: fetch + rebase in TS, bail with `rebase-failed` whenever conflicts surface. Rejected because the user explicitly wanted the agent to attempt resolution — modern coding agents handle most semantic merges competently, and bailing on every conflict makes the command markedly less useful than `git rebase + manual fix + retry`.

**Give the PR Writer agent full autonomy: rebase + push + `gh pr create` all done from inside the agent.** Requires widening the pr-writer sandbox to expose `~/.gitconfig`, `~/.ssh/`, and `~/.config/gh/auth.yml` — the worktree-only read scope from spec §15's security section was deliberately tight precisely because the PR body is posted publicly. A prompt injection in a Worker note could turn a leaked credential file into a public GitHub comment. The blast radius of widening the sandbox is much larger than the convenience gain, so credentialed steps stay in TS.

**Add a new `conflict-resolver` role to the `AgentRole` union.** Would require fanout into every adapter's sandbox configuration (`claude-settings.ts`, `codex.ts`), the orchestrator's `toolset.ts`, the schema layer, and the `runAgent` helper machinery. The role's tool surface is identical to the Worker's by design (Bash + Edit + Write inside the worktree), and the only thing that needs to differ is the prompt — which is already loaded per-call. Reusing `role: "worker"` keeps the change footprint to one prompt file, one helper function, and one set of tests. The behavioral discipline lives in the prompt; the sandbox / toolset don't need to know.

**Hybrid: TS rebase, then LLM only for conflict resolution.** This is what we ended up doing. The "hybrid" framing implied a fallback path; the implementation just makes the agent the single conflict-handler. Same outcome.

## Consequences

- `evolving pr` always rebases — even on `--dry-run` — because the rebased state determines what the PR will contain. `--dry-run` skips the network-touching push and `gh` call, but the worktree itself is rebased. This is documented in §15.
- The PR Writer sees the **post-rebase** commit hashes. Keep-log entries (indexed by their original `commit` field) are remapped to the new short hashes by positional alignment against the pre-rebase commit list; if the counts diverge (a commit was elided as already-applied upstream), the enrichment is skipped rather than mis-attributed.
- The push is now `git push --force-with-lease -u origin <branch>` instead of a plain `push -u` — necessary because rebase rewrote history, safe because the leased form still refuses to overwrite remote work the local clone has never observed.
- New exit kinds: `fetch-failed` (network / unknown remote) and `rebase-failed` (non-conflict rebase failure, residual markers after agent, resolver agent failure, iteration cap, or `git add` failure).
- The conflict-resolver loop is bounded at ten iterations so a pathological agent (one that keeps re-introducing markers) cannot pin the CPU. The cap is generous for realistic rebases; any branch hitting it almost certainly has a deeper problem that warrants a human.
- The agent's sandbox / network surface is **unchanged** — pr-writer remains the read-only role spec §15 described, and the conflict-resolver invocation rides on the Worker's existing per-adapter configuration.
- What would invalidate this: if the agent reliably leaves rebases in a bad state (residual markers, half-applied edits) the user has to clean up by hand, the tradeoff inverts and Option A (deterministic-only) becomes the right call. The `rebase-failed` exit always restores the worktree to its pre-rebase state, so the worst case is a wasted agent call — not a corrupted branch.
