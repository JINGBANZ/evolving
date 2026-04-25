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

import { readFile as fsReadFile } from "node:fs/promises";
import picomatch from "picomatch";
import { z } from "zod";
import { resolveInsideCwd } from "./path-scope.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

type ScopedReadFileInput = z.infer<typeof inputSchema>;

export interface ScopedReadFileOptions {
  /** Globs (cwd-relative) that the `path` argument must match at least one of. */
  allowedGlobs: readonly string[];
}

const DEFAULT_LIMIT = 2_000;

export function createScopedReadFile(options: ScopedReadFileOptions): Tool<ScopedReadFileInput> {
  const { allowedGlobs } = options;
  const matcher = picomatch([...allowedGlobs]);
  const globsLabel = allowedGlobs.join(", ");

  return {
    name: "readFile",
    description: `Read a file at \`path\` with line-based pagination. \`path\` is restricted to: ${globsLabel}. Reads outside this allowlist are rejected.`,
    inputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      if (!matcher(input.path)) {
        return {
          data: `path '${input.path}' is outside the allowed glob set [${globsLabel}]`,
          isError: true,
        };
      }

      const scope = await resolveInsideCwd(input.path, ctx.cwd);
      if (!scope.ok) {
        return { data: scope.error, isError: true };
      }

      const offset = input.offset ?? 1;
      const limit = input.limit ?? DEFAULT_LIMIT;

      let content: string;
      try {
        content = await fsReadFile(scope.absolute, "utf8");
      } catch (err) {
        return { data: errorMessage(err), isError: true };
      }

      const lines = content.split("\n");
      const totalLines = lines.length;
      const start = offset - 1;
      const end = Math.min(start + limit, totalLines);
      const slice = lines.slice(start, end);

      const header =
        `// ${input.path} — lines ${offset}-${start + slice.length} of ${totalLines}` +
        (end >= totalLines ? " (EOF)" : "");

      return { data: applyHardBackstop(`${header}\n${slice.join("\n")}`), isError: false };
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
