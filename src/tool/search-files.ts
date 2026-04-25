/**
 * `searchFiles` — regex search across files. Wraps ripgrep (`rg`) so we
 * inherit its glob, gitignore, and binary-detection semantics. Results are
 * head-limited per `wiki/specification.md` §3 Tool Layer Contract: the
 * agent gets the first N matches plus a `wasTruncated` signal so it can
 * tighten the pattern or narrow the path rather than silently losing hits.
 *
 * Path safety: an optional `path` is scoped inside `ctx.cwd` (layer-1
 * invariant — same as `readFile` / `listFiles`). Globs are interpreted by
 * ripgrep against the search path and cannot escape it.
 *
 * Failure mode: if `rg` is not on PATH, the tool returns a clear error
 * naming what's missing. The orchestrator should consider this a setup
 * defect rather than a per-cycle crash signal.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { resolveInsideCwd } from "./path-scope.js";
import { applyHardBackstop, type Tool, type ToolResult } from "./types.js";

const inputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  glob: z.string().optional(),
  caseInsensitive: z.boolean().optional(),
  limit: z.number().int().min(1).optional(),
});

type SearchFilesInput = z.infer<typeof inputSchema>;

const DEFAULT_LIMIT = 100;

interface Match {
  path: string;
  line: number;
  text: string;
}

export const searchFiles: Tool<SearchFilesInput> = {
  name: "searchFiles",
  description:
    "Search files for a regex pattern (ripgrep semantics). Optional `path` scopes the search to a subdirectory of cwd; `glob` filters files (e.g. '*.ts'); `caseInsensitive` toggles case folding; `limit` defaults to 100. If `wasTruncated` is true in the header, narrow the pattern or path.",
  inputSchema,
  async execute(input, ctx): Promise<ToolResult> {
    const limit = input.limit ?? DEFAULT_LIMIT;
    const searchPath = input.path ?? ".";

    const scope = await resolveInsideCwd(searchPath, ctx.cwd);
    if (!scope.ok) {
      return { data: scope.error, isError: true };
    }

    const args = ["--color=never", "--line-number", "--no-heading"];
    if (input.caseInsensitive) args.push("-i");
    if (input.glob) args.push("-g", input.glob);
    args.push("--", input.pattern, scope.absolute);

    const result = await runRipgrep(args, ctx.cwd, limit);
    if (result.kind === "error") {
      return { data: result.message, isError: true };
    }

    const lines = result.matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
    const header =
      `// ${result.matches.length} match${result.matches.length === 1 ? "" : "es"}` +
      (result.wasTruncated ? ` (truncated at ${limit}; refine the query)` : "");
    const data = applyHardBackstop(`${header}\n${lines.join("\n")}`);
    return { data, isError: false };
  },
};

type RipgrepResult =
  | { kind: "ok"; matches: Match[]; wasTruncated: boolean }
  | { kind: "error"; message: string };

function runRipgrep(args: string[], cwd: string, limit: number): Promise<RipgrepResult> {
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd, shell: false });
    const matches: Match[] = [];
    let wasTruncated = false;
    let stderr = "";
    let killed = false;

    const rl = createInterface({ input: child.stdout });

    rl.on("line", (raw) => {
      if (matches.length >= limit) {
        wasTruncated = true;
        if (!killed) {
          killed = true;
          child.kill("SIGTERM");
        }
        return;
      }
      const m = parseLine(raw);
      if (m) matches.push(m);
    });

    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });

    child.on("error", (err) => {
      const msg =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "ripgrep ('rg') is not on PATH — install it (e.g. brew install ripgrep) to use searchFiles"
          : `failed to spawn rg: ${err.message}`;
      resolve({ kind: "error", message: msg });
    });

    child.on("close", (code) => {
      // rg exits 0 on matches, 1 on no matches, 2 on error. Early-kill via
      // SIGTERM produces a non-zero exit too — treat that as success when we
      // already collected our limit.
      //
      // Trade-off: if rg encounters a legitimate error (e.g. malformed UTF-8)
      // *after* we've already SIGTERM'd it, we'll mask the error and report
      // success with whatever matches we did collect. Acceptable because the
      // matches we have are real, and the alternative — propagating an error
      // for a search that succeeded enough — is worse for the agent.
      if (code === 0 || code === 1 || killed) {
        resolve({ kind: "ok", matches, wasTruncated });
      } else {
        resolve({ kind: "error", message: `rg exited ${code}: ${stderr.trim()}` });
      }
    });
  });
}

function parseLine(line: string): Match | null {
  // ripgrep format: <path>:<line>:<text>
  const firstColon = line.indexOf(":");
  if (firstColon < 0) return null;
  const secondColon = line.indexOf(":", firstColon + 1);
  if (secondColon < 0) return null;
  const path = line.slice(0, firstColon);
  const lineNumStr = line.slice(firstColon + 1, secondColon);
  const text = line.slice(secondColon + 1);
  const lineNum = Number.parseInt(lineNumStr, 10);
  if (!Number.isFinite(lineNum)) return null;
  return { path, line: lineNum, text };
}
