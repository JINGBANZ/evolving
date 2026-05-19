/**
 * Per-role toolset assembly. Given a role and the project's runtime
 * context (config + paths), returns the exact set of tools that role's
 * agent process is allowed to invoke. The mapping comes from
 * `wiki/specification.md` §3 (Tool Permissions Per Agent):
 *
 *   scout         → readFile, searchFiles, listFiles
 *   worker        → readFile, searchFiles, listFiles, runCommand,
 *                   writeFile, deleteFile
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
import type { AgentRole } from "./types.js";

export type { AgentRole } from "./types.js";

export interface ToolsetPaths {
  /** Absolute path to the cycle log JSONL for the current run. */
  logPath: string;
  /** cwd-relative globs the Retrospector's readFile is restricted to. */
  retrospectorReadGlobs: readonly string[];
}

/**
 * Glob set the Retrospector's `readFile` is restricted to. Prompts live at
 * the run-independent `.evolving/prompts/` directory under the run-path
 * layout (spec §11), so the same glob applies regardless of which run is
 * being retrospected.
 */
export function defaultRetrospectorGlobs(): readonly string[] {
  return [".evolving/prompts/*.md"];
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
  /**
   * Optional caller-owned AbortSignal. Forwarded into the Worker's
   * `runCommand` factory so an orchestrator-side SIGINT tears down the
   * bash-tool subprocess instead of waiting on `runCommand`'s 5-minute
   * default timeout. Closes the M1.3 bash-tool gap: with this in place,
   * any future caller that threads `runAbort.signal` into `buildToolset`
   * gets end-to-end abort semantics through to the sandbox spawn.
   */
  signal?: AbortSignal,
  // biome-ignore lint/suspicious/noExplicitAny: Tool palette is heterogeneous; each tool has its own input shape.
): Tool<any>[] {
  switch (role) {
    case "scout":
    case "gatekeeper":
    case "pr-writer":
      return [readFile, searchFiles, listFiles];

    case "worker": {
      if (!sandbox) {
        throw new Error("buildToolset(worker, …) requires a sandbox");
      }
      return [
        readFile,
        searchFiles,
        listFiles,
        createRunCommand({ sandbox, signal }),
        createWriteFile(),
        createDeleteFile(),
      ];
    }

    case "retrospector":
      return [
        createReadLog({ logPath: paths.logPath, maxWindowSize: config.retrospect.windowSize }),
        createScopedReadFile({ allowedGlobs: paths.retrospectorReadGlobs }),
      ];
  }
}
