/**
 * `writeFile` — Worker-only tool. Writes `content` to `path`, creating
 * parent directories as needed. Validates against the full mutation
 * policy (cwd-scope, `.git/` layer-1 block, protected paths, allowed
 * extensions) before touching the filesystem.
 *
 * Path safety chain: `mutation-policy.ts` → `path-scope.ts` → `node:fs`.
 * The tool body never duplicates the checks; it delegates and acts on
 * the result.
 *
 * Returns `isError: true` with a message on policy rejection or fs
 * failure. Success returns a one-line confirmation including the byte
 * count so the agent can sanity-check what landed.
 */

import { writeFile as fsWriteFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { checkMutationPath, type MutationPolicy } from "./mutation-policy.js";
import type { Tool, ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

type WriteFileInput = z.infer<typeof inputSchema>;

export interface WriteFileOptions {
  protectedPaths: readonly string[];
  allowedFileExtensions: readonly string[];
}

export function createWriteFile(options: WriteFileOptions): Tool<WriteFileInput> {
  const policy: MutationPolicy = {
    protectedPaths: options.protectedPaths,
    allowedFileExtensions: options.allowedFileExtensions,
  };

  return {
    name: "writeFile",
    description:
      "Write `content` to `path` (UTF-8). Creates parent directories. Rejected for paths outside cwd, inside .git/, in any configured protected path, or with a disallowed extension.",
    inputSchema,
    async execute(input, ctx): Promise<ToolResult> {
      const check = await checkMutationPath(input.path, ctx.cwd, policy);
      if (!check.ok) {
        return { data: check.reason, isError: true };
      }

      try {
        await mkdir(dirname(check.absolute), { recursive: true });
        await fsWriteFile(check.absolute, input.content, "utf8");
      } catch (err) {
        return { data: errorMessage(err), isError: true };
      }

      return {
        data: `wrote ${Buffer.byteLength(input.content, "utf8")} bytes to ${input.path}`,
        isError: false,
      };
    },
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
