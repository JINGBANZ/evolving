/**
 * Shared policy gate for mutating tools (`writeFile`, `deleteFile`).
 *
 * Layered checks, strictest first (per `wiki/specification.md` §10 → Tool
 * Filter Precedence):
 *
 *   1. cwd-scope — `resolveInsideCwd` (lexical + symlink-aware).
 *   2. `.git/` — layer-1 framework-disallowed; hardcoded, never overridable.
 *      The repository's metadata is off-limits to agents regardless of config.
 *
 * Failure on any layer returns `{ ok: false, reason }` with a message
 * explicit enough that the agent can correct course. Success returns the
 * cwd-anchored absolute path so the caller can pass it straight to fs.
 */

import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { resolveInsideCwd } from "./path-scope.js";

export type MutationPolicyResult = { ok: true; absolute: string } | { ok: false; reason: string };

const GIT_DIR = ".git";

export async function checkMutationPath(
  inputPath: string,
  cwd: string,
): Promise<MutationPolicyResult> {
  const scope = await resolveInsideCwd(inputPath, cwd);
  if (!scope.ok) {
    return { ok: false, reason: scope.error };
  }

  // `scope.absolute` is realpath'd when the path exists; lexical otherwise.
  // Compute `rel` against a realpath'd cwd so both sides agree (macOS's
  // /var → /private/var symlink would otherwise produce a non-relative result).
  const cwdReal = await realpath(cwd).catch(() => resolve(cwd));
  const rel = relative(cwdReal, scope.absolute);

  // Reject any `.git` segment, not just a top-level one. A vendored repo at
  // `src/vendor/foo/.git/HEAD` is just as much repo metadata as the project's
  // own; corrupting either is irrecoverable. See ADR 011.
  if (rel.split("/").includes(GIT_DIR)) {
    return {
      ok: false,
      reason: `path '${inputPath}' contains a .git segment — repository metadata is off-limits to agents (layer-1 framework-disallowed)`,
    };
  }

  return { ok: true, absolute: scope.absolute };
}
