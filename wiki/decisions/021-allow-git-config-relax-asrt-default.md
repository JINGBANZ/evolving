# 021. Set `allowGitConfig: true` on the ASRT profile

**Status:** accepted

## Context

ASRT's macOS profile applies two universal write-deny rules to every confined process, independent of the caller's `denyWrite` configuration:

- `**/.git/hooks/**` — always.
- `**/.git/config` — unless `filesystem.allowGitConfig: true` is set.

Both are documented as default-safe guards for the cwd's `.git` directory. As universal globs they also fire for any `.git/...` path elsewhere on the filesystem.

That bites us at the test-suite boundary. The project's own test helpers (`tests/helpers/temp-git-repo.ts` and the duplicated `withRepo`/`withCycleRepo` helpers in the e2e files) create throwaway git repos under `os.tmpdir()`, which inside our sandbox is `<userRepo>/.evolving/runs/<runId>/sandbox-tmp/`. `git init` writes `<tmprepo>/.git/config` (to set `core.repositoryformatversion`) and copies hook samples into `<tmprepo>/.git/hooks/`. Both targets match the universal globs, so every `git init` under sandbox fails with `Operation not permitted`.

This wasn't a problem until `evolving run` was pointed at the evolving repo itself (the dogfood case) — at which point `bun test` is the baseline command and runs inside the sandbox. 185 of 821 tests failed; every cycle crashed at `baseline → runtime_error` before any agent could run.

The targeted denies in `buildSandboxProfile` (see [sandbox.md "Filesystem write"](../sandbox.md)) already protect the paths we actually care about:

- `<userRepo>/.git/config` and `<userRepo>/.git/hooks/` — explicit deny entries.
- `<worktreeRoot>/.git` (the whole subtree) — explicit deny entry.

ASRT's universal `**/.git/config` glob is, for us, defence in depth on top of those — and it has a concrete cost (every test-suite `git init` under sandbox fails).

## Decision

Set `allowGitConfig: true` on the `SandboxProfile` produced by `buildSandboxProfile`, which `profileToAsrtConfig` forwards to ASRT. This drops only the universal `**/.git/config` write-deny; the targeted denies above are unchanged.

For the `**/.git/hooks/**` half, ASRT exposes no equivalent opt-out. The test helpers pass `git init --template=` (empty) instead, so no hook samples get copied; the targeted `<userRepo>/.git/hooks/` deny continues to protect the user repo's hooks.

## Alternatives considered

- **Leave `allowGitConfig: false`; rewrite the test suite to avoid `git init`.** Possible for unit tests that only need the *appearance* of a git repo, but the integration tests under `tests/integration/git/*` exercise `src/git/*` (`runGit`, `checkpoint`, `branch`, `diff-summary`, `worktree`) — those *must* run against a real `git init`'d repo. Working around that would mean stubbing git itself, which defeats the integration tests' purpose.
- **Run baseline tests outside the sandbox.** Breaks the "every cycle child process is confined" invariant in [sandbox.md](../sandbox.md). Defence in depth in production is more valuable than catching the rare case where an agent's malicious gitconfig affects a tmp-only repo.
- **Patch ASRT to make the universal globs opt-out individually.** Possible but multiplies the surface; ASRT changes break our pinned-version posture (see [017](./017-asrt-process-sandbox.md)). Setting an already-supported flag is preferable.

## Consequences

- The agent can now write `.git/config` files inside `sandboxTmp` (its allowed `$TMPDIR`) and inside the worktree-relative paths it already had write access to. The user repo's `.git/config` and the worktree's `.git` subtree remain off-limits via the targeted denies — the relaxation does not widen the agent's access to anything we care about.
- The test suite's `withTempGitRepo` and equivalents work uniformly on host and inside the sandbox. The dogfood case (`evolving run` on the evolving repo) clears baseline preflight.
- A future ASRT upgrade that drops `allowGitConfig` as a supported flag would surface as a Zod parse error against `SandboxRuntimeConfigSchema` at our build time (per the pinned-version posture) — not a silent runtime escape.
- This decision would be invalidated if ASRT added a scoped `.git/config` relaxation (e.g. "drop the universal deny only for paths matching this allowlist"). That would let us keep the universal protection elsewhere and re-enable it for `sandboxTmp` specifically; revisit if/when that lands.
