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
 * The Worker's `runCommand` allowlist is the union of two sources per
 * spec §3 line 188:
 *
 *   - `boundaries.allowedCommands` (the user's explicit allowlist)
 *   - `[testing.command]` (so the Worker can run tests during dev)
 *
 * **Metric commands are deliberately NOT in the Worker's allowlist.**
 * Spec §10 line 513 says metric commands run through "the same
 * command-whitelist machinery as `runCommand`" — that's the orchestrator's
 * metric runner using `validateCommand`, not the Worker's tool. Letting
 * the Worker invoke metric commands during its phase would burn its
 * time-budget on a measurement the orchestrator will redo anyway, and
 * would let the Worker game noisy directional scalars (Lighthouse,
 * benchmarks) by re-running until a favorable sample landed.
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
   * Sandbox handle the Worker's `runCommand` routes through. Optional during
   * the strangler migration (Tasks 18–20); becomes required in Task 21 once
   * every production caller threads one in. When undefined, `runCommand`
   * falls back to its legacy validate-command + child_process path so
   * test-only call sites keep working without rewriting their fixtures.
   */
  sandbox?: SandboxManager,
  // biome-ignore lint/suspicious/noExplicitAny: Tool palette is heterogeneous; each tool has its own input shape.
): Tool<any>[] {
  switch (role) {
    case "scout":
    case "gatekeeper":
      return [readFile, searchFiles, listFiles];

    case "worker": {
      const runCommand = sandbox
        ? createRunCommand({ sandbox })
        : createRunCommand({ allowedCommands: workerAllowedCommands(config) });
      // biome-ignore lint/suspicious/noExplicitAny: heterogeneous palette
      const tools: Tool<any>[] = [
        readFile,
        searchFiles,
        listFiles,
        runCommand,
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
