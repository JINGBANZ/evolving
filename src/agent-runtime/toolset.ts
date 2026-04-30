/**
 * Per-role toolset assembly. Given a role and the project's runtime
 * context (config + paths), returns the exact set of tools that role's
 * agent process is allowed to invoke. The mapping comes from
 * `wiki/specification.md` §3 (Tool Permissions Per Agent):
 *
 *   scout         → readFile, searchFiles, listFiles
 *   worker        → readFile, searchFiles, listFiles, runCommand,
 *                   writeFile (+ deleteFile when allowDelete: true)
 *   gatekeeper    → readFile, searchFiles, listFiles
 *   retrospector  → readLog, scoped readFile (.evolving prompts only)
 *
 * The Worker's `runCommand` is gated by the `SandboxManager` — every
 * spawn flows through ASRT (bwrap on Linux/WSL2, sandbox-exec on macOS)
 * with the worktree as the sole writable region and the user's `.git/`,
 * credentials, and out-of-tree paths in the deny set. There is no
 * command allowlist; isolation is enforced at the OS level rather than
 * by string matching.
 *
 * The runtime adapter (when built) consumes this directly — it does not
 * pick its own palette.
 */

import { DEFAULT_TAG } from "../persistence/tag-paths.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { Config } from "../schema/config.js";
import { createDeleteFile } from "../tool/delete-file.js";
import { listFiles } from "../tool/list-files.js";
import { readFile } from "../tool/read-file.js";
import { createReadLog } from "../tool/read-log.js";
import { createRunCommand } from "../tool/run-command.js";
import { createScopedReadFile } from "../tool/scoped-read-file.js";
import { searchFiles } from "../tool/search-files.js";
import type { Tool } from "../tool/types.js";
import { createWriteFile } from "../tool/write-file.js";

export type AgentRole = "scout" | "worker" | "gatekeeper" | "retrospector";

export interface ToolsetPaths {
  /** Absolute path to the cycle log JSONL for the current tag. */
  logPath: string;
  /** cwd-relative globs the Retrospector's readFile is restricted to. */
  retrospectorReadGlobs: readonly string[];
}

const DEFAULT_RETROSPECTOR_GLOBS = [".evolving/prompts/*.md", ".evolving/*/prompts/*.md"] as const;

/**
 * Glob set the Retrospector's `readFile` is restricted to.
 *
 * For a known tag (the orchestrator passes one when it knows it), the glob
 * is narrowed to **that tag's** prompts dir only — so a Retrospector run on
 * `evolving/<tag>` cannot read prompts from a sibling tag. Default tag uses
 * the flat layout (`.evolving/prompts/*.md`); non-default tags use the
 * namespaced layout (`.evolving/<tag>/prompts/*.md`). See spec §11.
 *
 * Callers that don't yet know the tag (e.g. tests, ad-hoc tooling) can call
 * this without an argument to fall back to the union of both layouts.
 */
export function defaultRetrospectorGlobs(tag?: string): readonly string[] {
  if (tag === undefined) return DEFAULT_RETROSPECTOR_GLOBS;
  if (tag === DEFAULT_TAG) return [".evolving/prompts/*.md"];
  return [`.evolving/${tag}/prompts/*.md`];
}

export function buildToolset(
  role: AgentRole,
  config: Config,
  paths: ToolsetPaths,
  /**
   * Sandbox handle the Worker's `runCommand` routes through. Required for
   * the worker role; ignored for read-only roles. Production callers always
   * thread one in via `runAgent`.
   */
  sandbox?: SandboxManager,
  // biome-ignore lint/suspicious/noExplicitAny: Tool palette is heterogeneous; each tool has its own input shape.
): Tool<any>[] {
  switch (role) {
    case "scout":
    case "gatekeeper":
      return [readFile, searchFiles, listFiles];

    case "worker": {
      if (!sandbox) {
        throw new Error("buildToolset(worker, …) requires a sandbox");
      }
      // biome-ignore lint/suspicious/noExplicitAny: heterogeneous palette
      const tools: Tool<any>[] = [
        readFile,
        searchFiles,
        listFiles,
        createRunCommand({ sandbox }),
        createWriteFile({
          protectedPaths: config.boundaries.protectedPaths,
          allowedFileExtensions: config.boundaries.allowedFileExtensions,
        }),
      ];
      if (config.boundaries.allowDelete) {
        tools.push(createDeleteFile({ protectedPaths: config.boundaries.protectedPaths }));
      }
      return tools;
    }

    case "retrospector":
      return [
        createReadLog({ logPath: paths.logPath, maxWindowSize: config.retrospect.windowSize }),
        createScopedReadFile({ allowedGlobs: paths.retrospectorReadGlobs }),
      ];
  }
}

/**
 * Worker's `runCommand` allowlist: the user's explicit `allowedCommands`
 * plus the test command so the Worker can iterate against tests during
 * its phase. **Metric commands are deliberately excluded** — see the
 * module header for the reasoning. The orchestrator's metric runner
 * uses `metricAllowedCommands` instead.
 */
export function workerAllowedCommands(config: Config): string[] {
  const merged = new Set<string>();
  for (const cmd of config.boundaries.allowedCommands) merged.add(cmd);
  merged.add(config.testing.command);
  return [...merged];
}

/**
 * Orchestrator-side allowlist used when running scalar metric commands
 * (per spec §10 line 513). Metric commands are the only thing this list
 * covers — the orchestrator runs them outside the Worker phase, and we
 * deliberately don't broaden it to the Worker's allowlist (no need, and
 * narrower is safer).
 */
export function metricAllowedCommands(config: Config): string[] {
  const set = new Set<string>();
  for (const metric of Object.values(config.metrics)) set.add(metric.command);
  return [...set];
}
