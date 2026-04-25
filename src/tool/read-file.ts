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
import { resolve } from "node:path";
import { z } from "zod";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

type ReadFileInput = z.infer<typeof inputSchema>;

const DEFAULT_LIMIT = 2_000;

export const readFile: Tool<ReadFileInput> = {
  name: "readFile",
  description:
    "Read a file at `path` with line-based pagination. `offset` is 1-indexed; defaults to 1. `limit` defaults to 2000. Returning fewer than `limit` lines means EOF.",
  inputSchema,
  async execute(input, ctx): Promise<ToolResult> {
    const offset = input.offset ?? 1;
    const limit = input.limit ?? DEFAULT_LIMIT;

    const absolute = resolve(ctx.cwd, input.path);
    if (!isInsideCwd(absolute, ctx.cwd)) {
      return {
        data: `path '${input.path}' resolves outside the working directory`,
        isError: true,
      };
    }

    let content: string;
    try {
      content = await fsReadFile(absolute, "utf8");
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

    const data = applyHardBackstop(`${header}\n${slice.join("\n")}`);
    return { data, isError: false };
  },
};

function isInsideCwd(absolute: string, cwd: string): boolean {
  const cwdResolved = resolve(cwd);
  return absolute === cwdResolved || absolute.startsWith(`${cwdResolved}/`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
