import { describe, expect, test } from "bun:test";
import { buildClaudeSettings } from "../../../src/agent-runtime/adapters/claude-settings.js";

describe("buildClaudeSettings — worker", () => {
  test("worker can write inside the worktree, deny .git, sandbox enabled with hard gate", () => {
    const settings = buildClaudeSettings({
      role: "worker",
      worktreePath: "/tmp/worktree-xyz",
      allowedDomains: ["api.anthropic.com", "registry.npmjs.org"],
    });
    expect(settings).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        filesystem: {
          allowWrite: ["/tmp/worktree-xyz"],
          denyWrite: ["/tmp/worktree-xyz/.git"],
          allowRead: ["/tmp/worktree-xyz"],
        },
        network: { allowedDomains: ["api.anthropic.com", "registry.npmjs.org"] },
      },
      permissions: {
        allow: ["Read(*)", "Edit(*)", "Write(*)", "Glob(*)", "Grep(*)", "Bash(*)"],
      },
    });
  });
});

describe("buildClaudeSettings — scout / gatekeeper", () => {
  test("scout is read-only on the worktree with no write permissions", () => {
    const settings = buildClaudeSettings({
      role: "scout",
      worktreePath: "/tmp/wt",
      allowedDomains: ["api.anthropic.com"],
    });
    expect(settings).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        filesystem: { allowRead: ["/tmp/wt"], allowWrite: [] },
        network: { allowedDomains: ["api.anthropic.com"] },
      },
      permissions: {
        allow: ["Read(*)", "Glob(*)", "Grep(*)"],
        deny: ["Edit(*)", "Write(*)", "Bash(*)"],
      },
    });
  });

  test("gatekeeper produces the same shape as scout", () => {
    const settings = buildClaudeSettings({
      role: "gatekeeper",
      worktreePath: "/tmp/wt",
      allowedDomains: ["api.anthropic.com"],
    });
    expect(settings).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        filesystem: { allowRead: ["/tmp/wt"], allowWrite: [] },
        network: { allowedDomains: ["api.anthropic.com"] },
      },
      permissions: {
        allow: ["Read(*)", "Glob(*)", "Grep(*)"],
        deny: ["Edit(*)", "Write(*)", "Bash(*)"],
      },
    });
  });
});

describe("buildClaudeSettings — pr-writer", () => {
  test("pr-writer is read-only on the worktree and denies credential paths", () => {
    const settings = buildClaudeSettings({
      role: "pr-writer",
      worktreePath: "/tmp/wt",
      allowedDomains: ["api.anthropic.com"],
    }) as {
      sandbox: {
        enabled: boolean;
        failIfUnavailable: boolean;
        filesystem: { allowRead: string[]; denyRead?: string[]; allowWrite: string[] };
        network: { allowedDomains: string[] };
      };
      permissions: { allow: string[]; deny: string[] };
    };
    // Base shape — same allowRead/allowWrite/network as scout/gatekeeper.
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.failIfUnavailable).toBe(true);
    expect(settings.sandbox.filesystem.allowRead).toEqual(["/tmp/wt"]);
    expect(settings.sandbox.filesystem.allowWrite).toEqual([]);
    expect(settings.sandbox.network).toEqual({ allowedDomains: ["api.anthropic.com"] });
    // Allow/deny baseline.
    expect(settings.permissions.allow).toEqual(["Read(*)", "Glob(*)", "Grep(*)"]);
    expect(settings.permissions.deny.slice(0, 3)).toEqual(["Edit(*)", "Write(*)", "Bash(*)"]);
    // Credential-deny coverage. The body is posted publicly via `gh pr
    // create` — both layers (kernel sandbox + Claude Code permission gate)
    // must block credential reads so a prompt-injection or unlucky tool
    // call cannot surface secrets through the PR body.
    const denyRead = settings.sandbox.filesystem.denyRead ?? [];
    const expectedDenyReadFragments = [
      ".env",
      ".env.*",
      "*.pem",
      "*.key",
      ".git/config",
      ".git/credentials",
      "secrets/",
      ".aws/",
      ".ssh/",
    ];
    for (const fragment of expectedDenyReadFragments) {
      expect(denyRead.some((p) => p.includes(fragment))).toBe(true);
    }
    // Every denyRead path is anchored under the worktree.
    for (const p of denyRead) {
      expect(p.startsWith("/tmp/wt/")).toBe(true);
    }
    // permissions.deny carries Read(<glob>) rules for the same paths.
    const readDenies = settings.permissions.deny.filter((d) => d.startsWith("Read("));
    expect(readDenies.length).toBeGreaterThanOrEqual(expectedDenyReadFragments.length);
    expect(readDenies.some((d) => d.includes(".env"))).toBe(true);
    expect(readDenies.some((d) => d.includes(".git/credentials"))).toBe(true);
    expect(readDenies.some((d) => d.includes(".ssh"))).toBe(true);
    expect(readDenies.some((d) => d.includes(".aws"))).toBe(true);
    expect(readDenies.some((d) => d.includes(".pem"))).toBe(true);
    expect(readDenies.some((d) => d.includes(".key"))).toBe(true);
    expect(readDenies.some((d) => d.includes("secrets"))).toBe(true);
  });

  test("pr-writer ignores logPath (off-pipeline but not the retrospector)", () => {
    // Passing a logPath should be inert — the pr-writer arm doesn't widen
    // allowRead the way the retrospector does.
    const settings = buildClaudeSettings({
      role: "pr-writer",
      worktreePath: "/tmp/wt",
      allowedDomains: ["api.anthropic.com"],
      logPath: "/tmp/wt/.evolving/runs/abc/log.jsonl",
    }) as {
      sandbox: { filesystem: { allowRead: string[] } };
    };
    expect(settings.sandbox.filesystem.allowRead).toEqual(["/tmp/wt"]);
  });
});

describe("buildClaudeSettings — retrospector", () => {
  test("retrospector reads the worktree and the log path; no writes", () => {
    const settings = buildClaudeSettings({
      role: "retrospector",
      worktreePath: "/tmp/wt",
      allowedDomains: ["api.anthropic.com"],
      logPath: "/tmp/wt/.evolving/runs/abc/log.jsonl",
    });
    expect(settings).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        filesystem: {
          allowRead: ["/tmp/wt", "/tmp/wt/.evolving/runs/abc/log.jsonl"],
          allowWrite: [],
        },
        network: { allowedDomains: ["api.anthropic.com"] },
      },
      permissions: {
        allow: ["Read(*)", "Glob(*)", "Grep(*)"],
        deny: ["Edit(*)", "Write(*)", "Bash(*)"],
      },
    });
  });

  test("retrospector throws when logPath is missing", () => {
    expect(() =>
      buildClaudeSettings({
        role: "retrospector",
        worktreePath: "/tmp/wt",
        allowedDomains: [],
      }),
    ).toThrow("requires logPath");
  });
});

// Defensive default arm — unreachable in normal TS code thanks to the
// discriminated-union exhaustiveness check on AgentRole, but covered here
// so this file holds the project-wide 95% per-file coverage floor and so a
// future role variant that someone forgets to wire fails with the explicit
// message rather than returning `undefined`.
describe("buildClaudeSettings — exhaustiveness", () => {
  test("throws for an unknown role (synthetic input via cast)", () => {
    const ctx = {
      role: "fictional-role",
      worktreePath: "/tmp/wt",
      allowedDomains: [],
    } as unknown as Parameters<typeof buildClaudeSettings>[0];
    expect(() => buildClaudeSettings(ctx)).toThrow(/unknown role/);
  });
});
