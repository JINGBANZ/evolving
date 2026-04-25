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
 * The Worker's `runCommand` allowlist is the union of three sources per
 * spec §3 line 188 + §10 line 512:
 *
 *   - `boundaries.allowedCommands` (the user's explicit allowlist)
 *   - `[testing.command]` (so the Worker can run tests during dev)
 *   - `metrics[*].command` (so metric runs share the same gate)
 *
 * The runtime adapter (when built) consumes this directly — it does not
 * pick its own palette.
 */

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

export function defaultRetrospectorGlobs(): readonly string[] {
  return DEFAULT_RETROSPECTOR_GLOBS;
}

export function buildToolset(
  role: AgentRole,
  config: Config,
  paths: ToolsetPaths,
  // biome-ignore lint/suspicious/noExplicitAny: Tool palette is heterogeneous; each tool has its own input shape.
): Tool<any>[] {
  switch (role) {
    case "scout":
    case "gatekeeper":
      return [readFile, searchFiles, listFiles];

    case "worker": {
      // biome-ignore lint/suspicious/noExplicitAny: heterogeneous palette
      const tools: Tool<any>[] = [
        readFile,
        searchFiles,
        listFiles,
        createRunCommand({ allowedCommands: aggregateAllowedCommands(config) }),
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

export function aggregateAllowedCommands(config: Config): string[] {
  const merged = new Set<string>();
  for (const cmd of config.boundaries.allowedCommands) merged.add(cmd);
  merged.add(config.testing.command);
  for (const metric of Object.values(config.metrics)) merged.add(metric.command);
  return [...merged];
}
