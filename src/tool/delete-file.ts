/**
 * `deleteFile` — Worker-only tool, **conditionally exposed**. Per spec
 * §10's `allowDelete` enforcement, the orchestrator does not construct
 * this tool when `boundaries.allowDelete` is `false`. When constructed,
 * the tool itself enforces the same path invariants as `writeFile`
 * (cwd-scope, `.git/` layer-1 block).
 *
 * Refuses directories. Use `unlink`, not `rm -rf`; agents wanting to
 * remove a tree must do it file-by-file (a single deletion never
 * cascades).
 */

import { unlink } from "node:fs/promises";
import { z } from "zod";
import { checkMutationPath } from "./mutation-policy.js";
import type { Tool, ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1),
});

type DeleteFileInput = z.infer<typeof inputSchema>;

export function createDeleteFile(): Tool<DeleteFileInput> {
  return {
    name: "deleteFile",
    description:
      "Delete a single file at `path`. Refuses directories — use the tool repeatedly to remove a tree. Rejected for paths outside cwd or inside .git/.",
    inputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      const check = await checkMutationPath(input.path, ctx.cwd);
      if (!check.ok) {
        return { data: check.reason, isError: true };
      }

      try {
        await unlink(check.absolute);
      } catch (err) {
        return { data: errorMessage(err), isError: true };
      }

      return { data: `deleted ${input.path}`, isError: false };
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
