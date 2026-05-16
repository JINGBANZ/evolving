# 020. Sandbox `$HOME` and `$TMPDIR` live outside the worktree

**Status:** accepted

## Context

The sandbox rewrites the agent's `$HOME` and (on macOS) `$TMPDIR` to private directories so toolchain configuration discovery (`~/.config`, `~/.cache`, etc.) and tempfile writes can't reach the user's real home. Those directories must (a) exist on disk before the first sandboxed spawn — bun on macOS probes `$TMPDIR` before it will use it — and (b) be inside the sandbox's filesystem write-allow set.

The natural-first instinct is to place them inside the worktree (e.g. `<worktreeRoot>/.home/`, `<worktreeRoot>/.tmp/`) since the worktree is already in the write-allow set. That layout has a sharp failure mode: the very first `evolving run` after `evolving init` aborts the dirty-tree precheck because `bun install`'s setup spawn populated `<worktreeRoot>/.home/.bun/`, and `git status` inside the worktree sees that as untracked content. The natural-second fix — exclude `.home` and `.tmp` from the precheck via a pathspec filter — only suppresses the symptom: the directories still appear in any other `git status` the user (or a tool) runs inside the worktree, and a stray `git add -A` could capture them.

## Decision

The sandbox-private `$HOME` and `$TMPDIR` live under the per-run state directory, not the worktree:

- `<userRepo>/.evolving/runs/<runId>/sandbox-home/` — rewritten `$HOME`
- `<userRepo>/.evolving/runs/<runId>/sandbox-tmp/` — rewritten `$TMPDIR` (macOS)

They are pre-created at `evolving init` time, exposed on `RunPaths` as `sandboxHomeDir` / `sandboxTmpDir`, and threaded into `buildSandboxProfile` as explicit inputs. The profile's filesystem write-allow set lists them by path — they don't need to be inside the worktree for the sandbox to permit writes to them. `src/cli/run.ts` re-`mkdir`s them at startup (`recursive: true`) so a manual cleanup of `.evolving/runs/<runId>/` between cycles isn't fatal.

This separation matches the rest of the per-run state layout: `lock`, `log.jsonl`, `last-install`, and `violations/` already live under `.evolving/runs/<runId>/` and are gitignored at the user repo level. The sandbox dirs join them naturally.

## Alternatives considered

- **Keep them inside the worktree; filter the dirty-tree precheck.** Smallest patch, but the symptom recurs in every other `git status` the user runs in the worktree. Per-worktree `.git/info/exclude` doesn't work — git reads `info/exclude` only from the common gitdir.
- **Keep them inside the worktree; write to the common `.git/info/exclude`.** Invasive: modifies the user's main-repo git state and silently hides any `.home/` or `.tmp/` the user might create elsewhere.
- **Commit `.home/` and `.tmp/` to the worktree's `.gitignore` on the evolving branch.** Pollutes the user's tracked `.gitignore`, which would fast-forward back to `main` when the user merges the evolving branch.

All three are *workarounds for putting the dirs in the wrong place*. The relocation removes the workaround.

## Consequences

- The worktree's `git status` is genuinely clean across cycles — no special-case filter is needed at the precheck (`isCleanWorkingTree` stays a simple `git status --porcelain` wrapper).
- `removeWorktree` cleans up the worktree; `removeRunDir` (rollback's `rmRunDir`) cleans up the sandbox dirs. No new rollback step.
- `SandboxProfileInputs` gains two required fields (`sandboxHome`, `sandboxTmp`); the profile is no longer derivable from `worktreeRoot` alone. Callers — `init.ts`'s `defaultRunSetup`, `run.ts`'s `defaultSandboxFactory`, and the test-fallback `buildCycleSandbox` in `run-cycle.ts` — must supply them.
- A reader who sees `$HOME=<...>/sandbox-home/` in a sandboxed process tree now has to look outside the worktree to find toolchain caches. The new path is self-documenting (`sandbox-home`, `sandbox-tmp` vs. the old `.home`, `.tmp`) and the location matches the convention used by every other per-run artifact.
