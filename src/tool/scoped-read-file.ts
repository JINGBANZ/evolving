/**
 * `createScopedReadFile` — factory variant of `readFile` that adds a glob
 * allowlist on top of the cwd-scope check. Used for the Retrospector,
 * whose toolset (per `wiki/specification.md` §3) must surface `readFile`
 * but scoped to `.evolving/prompts/*.md` only — the agent should not be
 * able to inspect arbitrary project files at retrospect time.
 *
 * The tool keeps the name `readFile` so the Retrospector prompt and the
 * MCP wrapper see a uniform contract — the scope is invisible to the
 * agent except as a rejection message when it tries to read outside the
 * glob set.
 */

import picomatch from "picomatch";
import { type ReadFileInput, readFileInputSchema, readPaginated } from "./read-file.js";
import type { Tool, ToolResult } from "./types.js";

export interface ScopedReadFileOptions {
  /** Globs (cwd-relative) that the `path` argument must match at least one of. */
  allowedGlobs: readonly string[];
}

export function createScopedReadFile(options: ScopedReadFileOptions): Tool<ReadFileInput> {
  const { allowedGlobs } = options;
  const matcher = picomatch([...allowedGlobs]);
  const globsLabel = allowedGlobs.join(", ");

  return {
    name: "readFile",
    description: `Read a file at \`path\` with line-based pagination. \`path\` is restricted to: ${globsLabel}. Reads outside this allowlist are rejected.`,
    inputSchema: readFileInputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      if (!matcher(input.path)) {
        return {
          data: `path '${input.path}' is outside the allowed glob set [${globsLabel}]`,
          isError: true,
        };
      }
      return readPaginated(input, ctx.cwd);
    },
  };
}
