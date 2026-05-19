/**
 * Per-role inline-settings JSON builder for the claude-cli adapter.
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

export interface ClaudeSettingsContext {
  role: AgentRole;
  worktreePath: string;
  /**
   * Hosts the Worker's bash sandbox is allowed to reach. Always includes
   * the model API; per-project additions come from `evolving.config.json`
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
    case "pr-writer":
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
