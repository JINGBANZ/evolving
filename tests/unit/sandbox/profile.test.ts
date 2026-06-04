import { describe, expect, test } from "bun:test";
import { buildSandboxProfile } from "../../../src/sandbox/profile.js";

const inputs = {
  userRepoRoot: "/u/repo",
  worktreeRoot: "/u/repo/.evolving/worktrees/abc12345",
  runId: "abc12345",
  sandboxHome: "/u/repo/.evolving/runs/abc12345/sandbox-home",
  sandboxTmp: "/u/repo/.evolving/runs/abc12345/sandbox-tmp",
  network: "allow" as const,
  envPassthrough: ["FOO_BAR"],
  homePath: "/u/example",
};

describe("buildSandboxProfile", () => {
  test("worktree path is read-write", () => {
    expect(buildSandboxProfile(inputs).fsWrite.allow).toContain(
      "/u/repo/.evolving/worktrees/abc12345",
    );
  });
  test("user repo .git/config is read-only (denied)", () => {
    expect(buildSandboxProfile(inputs).fsWrite.deny).toContain("/u/repo/.git/config");
  });
  test("worktree's .git pointer file is denied (B-R3-2)", () => {
    expect(buildSandboxProfile(inputs).fsWrite.deny).toContain(
      "/u/repo/.evolving/worktrees/abc12345/.git",
    );
  });
  test("per-worktree config.worktree is denied (B-R4-1)", () => {
    expect(buildSandboxProfile(inputs).fsWrite.deny).toContain(
      "/u/repo/.git/worktrees/abc12345/config.worktree",
    );
  });
  test("enumerated per-worktree allow set: HEAD, index, logs, ORIG_HEAD, FETCH_HEAD, MERGE_HEAD, MERGE_MSG, COMMIT_EDITMSG", () => {
    const allow = buildSandboxProfile(inputs).fsWrite.allow;
    for (const f of [
      "HEAD",
      "index",
      "logs",
      "ORIG_HEAD",
      "FETCH_HEAD",
      "MERGE_HEAD",
      "MERGE_MSG",
      "COMMIT_EDITMSG",
    ]) {
      expect(allow).toContain(`/u/repo/.git/worktrees/abc12345/${f}`);
    }
  });
  test("evolving/<random> branch ref is read-write; refs/heads/main is denied", () => {
    const p = buildSandboxProfile(inputs);
    expect(p.fsWrite.allow).toContain("/u/repo/.git/refs/heads/evolving/abc12345");
    expect(p.fsWrite.deny).toContain("/u/repo/.git/refs/heads");
  });
  test("refs/stash and stash reflog are read-write (S-R4-4)", () => {
    const p = buildSandboxProfile(inputs);
    expect(p.fsWrite.allow).toContain("/u/repo/.git/refs/stash");
    expect(p.fsWrite.allow).toContain("/u/repo/.git/logs/refs/stash");
  });
  test("credentials are read-denied", () => {
    const deny = buildSandboxProfile(inputs).fsRead.deny;
    for (const p of [
      "/u/example/.ssh",
      "/u/example/.aws",
      "/u/example/.config/gh",
      "/u/example/.netrc",
      "/u/example/.gitconfig",
      "/u/example/.npmrc",
    ]) {
      expect(deny).toContain(p);
    }
  });
  test("fsRead.allow contains no ancestor of any deny entry (macOS Seatbelt last-match-wins regression)", () => {
    const p = buildSandboxProfile(inputs);
    for (const allowPath of p.fsRead.allow) {
      for (const denyPath of p.fsRead.deny) {
        const allowSep = allowPath === "/" ? "/" : `${allowPath}/`;
        const ancestors = denyPath === allowPath || denyPath.startsWith(allowSep);
        expect(ancestors).toBe(false);
      }
    }
  });
  test("network: 'deny' produces no-network profile", () => {
    expect(buildSandboxProfile({ ...inputs, network: "deny" }).network.mode).toBe("deny");
  });
  test("allowGitConfig=true drops ASRT's universal .git/config write deny", () => {
    // Required for `git init` to succeed inside `sandboxTmp` — git writes
    // `core.repositoryformatversion` to the new repo's `.git/config` on
    // every init. ASRT's mandatory `**\/.git/config` deny would otherwise
    // make every test-suite `withTempGitRepo` call fail with EPERM. Our
    // own `fsWrite.deny` still protects the user repo's `.git/config`.
    expect(buildSandboxProfile(inputs).allowGitConfig).toBe(true);
  });
  test("env passthrough carries the configured opt-in vars", () => {
    // Env isolation is allowlist-by-default (see `filterEnv` in manager.ts):
    // the profile carries no secret-scrub denylist, only the user's explicit
    // passthrough set, which the manager adds on top of the managed keys.
    expect(buildSandboxProfile(inputs).env.passthrough).toContain("FOO_BAR");
  });
  test("HOME rewritten to the per-run sandbox-home dir", () => {
    expect(buildSandboxProfile(inputs).env.home).toBe(
      "/u/repo/.evolving/runs/abc12345/sandbox-home",
    );
  });
  test("TMPDIR rewritten to the per-run sandbox-tmp dir", () => {
    expect(buildSandboxProfile(inputs).env.tmp).toBe("/u/repo/.evolving/runs/abc12345/sandbox-tmp");
  });
  test("sandbox-tmp is read-write so toolchains can use TMPDIR", () => {
    expect(buildSandboxProfile(inputs).fsWrite.allow).toContain(
      "/u/repo/.evolving/runs/abc12345/sandbox-tmp",
    );
  });
  test("sandbox-home is read-write so toolchains can use HOME", () => {
    expect(buildSandboxProfile(inputs).fsWrite.allow).toContain(
      "/u/repo/.evolving/runs/abc12345/sandbox-home",
    );
  });
});
