/**
 * Shared policy gate for mutating tools (`writeFile`, `deleteFile`).
 *
 * Layered checks, strictest first (per `wiki/specification.md` §10 → Tool
 * Filter Precedence):
 *
 *   1. cwd-scope — `resolveInsideCwd` (lexical + symlink-aware).
 *   2. `.git/` — layer-1 framework-disallowed; hardcoded, never overridable.
 *      The repository's metadata is off-limits to agents regardless of config.
 *   3. Protected paths — config denylist (`boundaries.protectedPaths`).
 *      Matched as path-prefixes against the cwd-relative path.
 *   4. Allowed extensions — config allowlist
 *      (`boundaries.allowedFileExtensions`). Only consulted when the caller
 *      requests it (writeFile yes, deleteFile no — spec §10 ties extensions
 *      only to writes).
 *
 * Failure on any layer returns `{ ok: false, reason }` with a message
 * explicit enough that the agent can correct course. Success returns the
 * cwd-anchored absolute path so the caller can pass it straight to fs.
 */

import { realpath } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import { resolveInsideCwd } from "./path-scope.js";

export interface MutationPolicy {
  protectedPaths: readonly string[];
  /** Required for writeFile; pass `null` to skip the extension check (deleteFile). */
  allowedFileExtensions: readonly string[] | null;
}

export type MutationPolicyResult = { ok: true; absolute: string } | { ok: false; reason: string };

const GIT_DIR = ".git";

export async function checkMutationPath(
  inputPath: string,
  cwd: string,
  policy: MutationPolicy,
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

  for (const protectedPrefix of policy.protectedPaths) {
    if (matchesProtectedPrefix(rel, protectedPrefix)) {
      return {
        ok: false,
        reason: `path '${inputPath}' is in a protected path ('${protectedPrefix}')`,
      };
    }
  }

  if (policy.allowedFileExtensions !== null) {
    const ext = extname(scope.absolute);
    if (!policy.allowedFileExtensions.includes(ext)) {
      const list = policy.allowedFileExtensions.join(", ");
      return {
        ok: false,
        reason: `extension '${ext || "(none)"}' is not in allowedFileExtensions [${list}]`,
      };
    }
  }

  return { ok: true, absolute: scope.absolute };
}

function matchesProtectedPrefix(rel: string, prefix: string): boolean {
  // Normalize trailing slash from the config side so 'src/auth/' and 'src/auth' both work.
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return rel === trimmed || rel.startsWith(`${trimmed}/`);
}
