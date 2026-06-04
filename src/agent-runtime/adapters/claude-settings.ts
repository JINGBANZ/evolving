/**
 * Per-role inline-settings JSON builder for the claude-code adapter.
 * Pure function; no I/O. The adapter passes the resulting object to
 * `claude --settings='<json>'` so Claude Code's host sandbox enforces
 * per-role OS isolation (Bash kernel-level via Seatbelt/bubblewrap;
 * file tools via permission rules) — see ADR 019.
 *
 * `failIfUnavailable: true` is a contract from ADR 019: autonomous
 * cycles must not silently fall back to unsandboxed agent bash. The
 * Claude Code default is `false`; the adapter is the responsible
 * enforcement point.
 */

import { join } from "node:path";
import type { AgentRole } from "../types.js";

/**
 * Patterns the pr-writer arm denies. The PR body is posted to GitHub —
 * keeping these paths out of the agent's read scope means a careless or
 * adversarial prompt cannot exfiltrate credentials through the body
 * text. Two parallel forms because two layers consume them: filesystem
 * paths (joined to the worktree root) for the kernel sandbox, and glob
 * strings for Claude Code's `permissions.deny` `Read(<glob>)` rules.
 *
 * Keep in sync with the spec §15 "Security" subsection.
 */
export const PR_WRITER_SECRET_PATHS: readonly string[] = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "*.pem",
  "**/*.pem",
  "*.key",
  "**/*.key",
  ".git/config",
  ".git/credentials",
  "secrets/**",
  ".aws/**",
  ".ssh/**",
];

export const PR_WRITER_SECRET_PATTERNS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/.git/config",
  "**/.git/credentials",
  "**/secrets/**",
  "**/.aws/**",
  "**/.ssh/**",
];

export interface ClaudeSettingsContext {
  role: AgentRole;
  worktreePath: string;
  /**
   * Hosts the Worker's bash sandbox is allowed to reach. Always includes
   * the model API; per-project additions come from `.evolving/config.json`
   * `runtime.allowedDomains`. Read-only roles inherit the same list —
   * `network.allowedDomains` applies uniformly across the Claude Code
   * session.
   */
  allowedDomains: readonly string[];
  /**
   * Cycle log path the Retrospector reads. Required when `role === "retrospector"`.
   * Ignored for other roles.
   */
  logPath?: string;
}

export function buildClaudeSettings(ctx: ClaudeSettingsContext): object {
  const baseSandbox = {
    enabled: true,
    failIfUnavailable: true,
    network: { allowedDomains: [...ctx.allowedDomains] },
  };

  switch (ctx.role) {
    case "scout":
    case "gatekeeper":
      return {
        sandbox: {
          ...baseSandbox,
          filesystem: {
            allowRead: [ctx.worktreePath],
            allowWrite: [],
          },
        },
        permissions: {
          allow: ["Read(*)", "Glob(*)", "Grep(*)"],
          deny: ["Edit(*)", "Write(*)", "Bash(*)"],
        },
      };
    case "pr-writer":
      // pr-writer runs read-only like scout/gatekeeper, BUT its output (the
      // PR body) is forwarded to `gh pr create` and posted publicly. The
      // role's filesystem read access spans the entire worktree, which can
      // legitimately contain checked-in `.env.example` / pem fixtures, plus
      // any out-of-band secrets a user leaves there. We layer denies at both
      // the kernel sandbox (`sandbox.filesystem.denyRead`) and the
      // Claude Code permission gate (`permissions.deny.Read(...)`) so neither
      // a file-tool nor a glob/grep can surface secrets into the agent's
      // context. Pattern syntax:
      //   - `sandbox.filesystem.denyRead`: absolute-path glob fragments
      //     joined to the worktree root. Seatbelt/bubblewrap match by path.
      //   - `permissions.deny`: Claude Code rule strings; `Read(<glob>)`
      //     blocks the in-process Read tool before it hits the OS.
      return {
        sandbox: {
          ...baseSandbox,
          filesystem: {
            allowRead: [ctx.worktreePath],
            denyRead: PR_WRITER_SECRET_PATHS.map((p) => join(ctx.worktreePath, p)),
            allowWrite: [],
          },
        },
        permissions: {
          allow: ["Read(*)", "Glob(*)", "Grep(*)"],
          deny: [
            "Edit(*)",
            "Write(*)",
            "Bash(*)",
            ...PR_WRITER_SECRET_PATTERNS.map((p) => `Read(${p})`),
          ],
        },
      };
    case "worker":
      return {
        sandbox: {
          ...baseSandbox,
          filesystem: {
            allowWrite: [ctx.worktreePath],
            denyWrite: [join(ctx.worktreePath, ".git")],
            allowRead: [ctx.worktreePath],
          },
        },
        permissions: {
          allow: ["Read(*)", "Edit(*)", "Write(*)", "Glob(*)", "Grep(*)", "Bash(*)"],
        },
      };
    case "retrospector": {
      if (!ctx.logPath) {
        throw new Error("buildClaudeSettings(retrospector) requires logPath");
      }
      return {
        sandbox: {
          ...baseSandbox,
          filesystem: {
            allowRead: [ctx.worktreePath, ctx.logPath],
            allowWrite: [],
          },
        },
        permissions: {
          allow: ["Read(*)", "Glob(*)", "Grep(*)"],
          deny: ["Edit(*)", "Write(*)", "Bash(*)"],
        },
      };
    }
    default: {
      const _exhaustive: never = ctx.role;
      throw new Error(`unknown role: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
