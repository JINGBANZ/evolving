/**
 * Resolves the on-disk paths used per tag, matching the file layout in
 * `wiki/specification.md` §11.
 *
 * Default tag (`main`) lives at the project root with a flat `.evolving/`
 * directory; non-default tags namespace under `.evolving/<tag>/`. Both
 * shapes share `evolving.config.json` at the root.
 */

import { join } from "node:path";

export const DEFAULT_TAG = "main";

export interface TagPaths {
  /** Append-only cycle log JSONL. Gitignored. */
  logPath: string;
  /** Runtime lockfile (single instance per tag). Gitignored. */
  lockPath: string;
  /** Human-editable per-agent system prompts. Tracked. */
  promptsDir: string;
  /** Retrospector output (markdown, gitignored). */
  retrospectivesDir: string;
}

export function resolveTagPaths(cwd: string, tag: string): TagPaths {
  if (tag === DEFAULT_TAG) {
    return {
      logPath: join(cwd, "evolving.log.jsonl"),
      lockPath: join(cwd, ".evolving", "lock"),
      promptsDir: join(cwd, ".evolving", "prompts"),
      retrospectivesDir: join(cwd, ".evolving", "retrospectives"),
    };
  }
  const base = join(cwd, ".evolving", tag);
  return {
    logPath: join(base, "evolving.log.jsonl"),
    lockPath: join(base, "lock"),
    promptsDir: join(base, "prompts"),
    retrospectivesDir: join(base, "retrospectives"),
  };
}
