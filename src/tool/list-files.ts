/**
 * `listFiles` — flat directory listing for a single directory.
 *
 * Strategy: head-limit + `wasTruncated` flag (per `wiki/specification.md` §3
 * Tool Layer Contract). Returns the first `limit` entries with a
 * `wasTruncated` line so the agent can refine the path or call again with a
 * subdirectory. Single level only — agents recurse by walking themselves.
 *
 * Path safety: the resolved directory must stay inside `ctx.cwd` (layer-1
 * invariant from `wiki/specification.md` §10).
 */

import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { applyHeadLimit } from "./head-limit.js";
import { resolveInsideCwd } from "./path-scope.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  path: z.string().min(1).default("."),
  limit: z.number().int().min(1).optional(),
});

type ListFilesInput = z.infer<typeof inputSchema>;

const DEFAULT_LIMIT = 500;

interface Entry {
  name: string;
  kind: "file" | "directory" | "other";
}

export const listFiles: Tool<ListFilesInput> = {
  name: "listFiles",
  description:
    "List the entries of a single directory. Each entry is annotated `dir`/`file`/`other`. `limit` defaults to 500; if `wasTruncated` is true, narrow the path or raise `limit`. Single level only — recurse by calling again with a child path.",
  inputSchema,
  async execute(input, ctx): Promise<ToolResult> {
    const limit = input.limit ?? DEFAULT_LIMIT;

    const scope = await resolveInsideCwd(input.path, ctx.cwd);
    if (!scope.ok) {
      return { data: scope.error, isError: true };
    }

    let names: string[];
    try {
      names = await readdir(scope.absolute);
    } catch (err) {
      return { data: errorMessage(err), isError: true };
    }
    names.sort();

    const entries: Entry[] = await Promise.all(names.map((name) => annotate(scope.absolute, name)));

    const head = applyHeadLimit(entries, limit);
    const lines = head.items.map((e) =>
      e.kind === "directory" ? `${e.name}/  (dir)` : `${e.name}  (${e.kind})`,
    );

    const header = `// ${input.path} — ${head.items.length} of ${head.totalSeen} entries${head.wasTruncated ? " (truncated)" : ""}`;
    const data = applyHardBackstop(`${header}\n${lines.join("\n")}`);
    return { data, isError: false };
  },
};

async function annotate(dir: string, name: string): Promise<Entry> {
  try {
    const s = await stat(resolve(dir, name));
    if (s.isDirectory()) return { name, kind: "directory" };
    if (s.isFile()) return { name, kind: "file" };
  } catch {
    // Broken symlinks, permission errors, race deletions, etc. fall through
    // to "other" — same as FIFOs/sockets/devices that stat resolves but that
    // are neither files nor directories. The agent gets a single uniform
    // signal: this entry exists but isn't a normal file or dir.
  }
  return { name, kind: "other" };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
