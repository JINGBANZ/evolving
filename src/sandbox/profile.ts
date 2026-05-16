import { join } from "node:path";

export type Network = "allow" | "deny";

export interface SandboxProfileInputs {
  userRepoRoot: string;
  worktreeRoot: string;
  runId: string;
  /**
   * Sandbox-private `$HOME` for the agent's processes. Lives outside the
   * worktree (under `.evolving/runs/<runId>/sandbox-home/`) so toolchain
   * caches written via `$HOME` never appear in the worktree's `git status`.
   */
  sandboxHome: string;
  /**
   * Sandbox-private `$TMPDIR`. Outside the worktree alongside `sandboxHome`.
   */
  sandboxTmp: string;
  network: Network;
  envPassthrough: string[];
  homePath: string;
}

export interface SandboxProfile {
  fsRead: { allow: string[]; deny: string[] };
  fsWrite: { allow: string[]; deny: string[] };
  /**
   * Opt out of ASRT's mandatory universal `**\/.git/config` write deny.
   *
   * ASRT applies that deny to every confined process as a default-safe
   * guard for the cwd's `.git/config`. Evolving has its own explicit
   * deny for the user repo's `.git/config` and the whole worktree
   * `.git` subtree (see `fsWrite.deny` below), so the universal glob
   * is redundant for the paths we care about — and it blocks legitimate
   * `git init` calls in `sandboxTmp` (e.g., the project's own test
   * suite running under `evolving run`, where every `git init` writes
   * `core.repositoryformatversion` to the new repo's `.git/config`).
   *
   * Setting `true` here drops only the universal glob, not our targeted
   * denies. The agent still cannot write the user repo's `.git/config`,
   * `.git/hooks`, or any path under the worktree's `.git`.
   */
  allowGitConfig: boolean;
  network: { mode: Network };
  env: { home: string; tmp: string; scrubPatterns: string[]; passthrough: string[] };
}

const DEFAULT_ENV_SCRUB = [
  "*_TOKEN",
  "*_KEY",
  "*_SECRET",
  "*PASSWORD*",
  "AWS_*",
  "GH_*",
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
];

const CREDENTIAL_PATHS = [
  ".ssh",
  ".aws",
  ".config/gh",
  ".netrc",
  ".gitconfig",
  ".npmrc",
  ".docker/config.json",
];

const PER_WORKTREE_RW = [
  "HEAD",
  "index",
  "ORIG_HEAD",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "MERGE_MSG",
  "COMMIT_EDITMSG",
  "logs",
];

export function buildSandboxProfile(i: SandboxProfileInputs): SandboxProfile {
  const userGit = join(i.userRepoRoot, ".git");
  const perWtree = join(userGit, "worktrees", i.runId);
  return {
    // ASRT's read model is default-allow-with-carve-outs: `deny` carves the
    // credential subtrees out of an otherwise-readable root, and `allow` is
    // strictly for *re-allowing within a denied region* — last-match-wins on
    // macOS Seatbelt. A broad entry like "/" in the re-allow set silently
    // un-does every deny on macOS (Seatbelt picks the latest matching rule).
    // The agent doesn't need any re-allows: nothing it legitimately reads
    // sits inside the credential roots.
    fsRead: {
      allow: [],
      deny: CREDENTIAL_PATHS.map((p) => join(i.homePath, p)),
    },
    fsWrite: {
      allow: [
        i.worktreeRoot,
        i.sandboxHome,
        i.sandboxTmp,
        join(userGit, "objects"),
        join(userGit, "refs", "heads", "evolving", i.runId),
        join(userGit, "refs", "stash"),
        join(userGit, "logs", "refs", "stash"),
        ...PER_WORKTREE_RW.map((f) => join(perWtree, f)),
      ],
      deny: [
        join(userGit, "config"),
        join(userGit, "hooks"),
        join(userGit, "info"),
        join(userGit, "packed-refs"),
        join(userGit, "refs", "heads"),
        join(userGit, "refs", "tags"),
        join(userGit, "refs", "remotes"),
        join(i.worktreeRoot, ".git"),
        join(perWtree, "config.worktree"),
        join(perWtree, "commondir"),
        join(perWtree, "gitdir"),
      ],
    },
    allowGitConfig: true,
    network: { mode: i.network },
    env: {
      home: i.sandboxHome,
      tmp: i.sandboxTmp,
      scrubPatterns: DEFAULT_ENV_SCRUB,
      passthrough: i.envPassthrough,
    },
  };
}
