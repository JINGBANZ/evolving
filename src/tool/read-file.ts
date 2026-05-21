/**
 * `readFile` — line-paginated file read. Used by Scout, Worker, Gatekeeper,
 * and (path-scoped) Retrospector.
 *
 * Strategy: pagination (per `wiki/specification.md` §3 Tool Layer Contract).
 * The agent passes `offset` (1-indexed) and `limit`; nothing is cut in the
 * middle of a file. Truncation is addressable: returning fewer lines than
 * requested means EOF; otherwise the agent advances `offset` by `limit`.
 *
 * Path safety: the resolved absolute path must stay inside `ctx.cwd`. This
 * is a layer-1 framework-disallowed invariant from `wiki/specification.md`
 * §10 — not configurable, applied inside the tool body.
 */

import { readFile as fsReadFile } from "node:fs/promises";
import { z } from "zod";
import { errorMessage } from "./error-message.js";
import { resolveInsideCwd } from "./path-scope.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

export type ReadFileInput = z.infer<typeof inputSchema>;
export { inputSchema as readFileInputSchema };

const DEFAULT_LIMIT = 2_000;

export const readFile: Tool<ReadFileInput> = {
  name: "readFile",
  description:
    "Read a file at `path` with line-based pagination. `offset` is 1-indexed; defaults to 1. `limit` defaults to 2000. Returning fewer than `limit` lines means EOF.",
  inputSchema,
  async execute(input, ctx): Promise<ToolResult> {
    return readPaginated(input, ctx.cwd);
  },
};

/**
 * Shared body for the paginated `readFile` tool and its scoped variant.
 * Resolves `path` inside `cwd`, reads the file, slices `[offset, offset+limit)`
 * (1-indexed offset), and renders the header + EOF marker.
 *
 * Exported so `createScopedReadFile` can layer a glob-allowlist check on top
 * without re-implementing pagination semantics.
 */
export async function readPaginated(input: ReadFileInput, cwd: string): Promise<ToolResult> {
  const offset = input.offset ?? 1;
  const limit = input.limit ?? DEFAULT_LIMIT;

  const scope = await resolveInsideCwd(input.path, cwd);
  if (!scope.ok) {
    return { data: scope.error, isError: true };
  }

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
}
