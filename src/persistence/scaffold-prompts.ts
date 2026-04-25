/**
 * Writes the four default agent system prompts into the role-specific
 * directory at `evolving init` time. Per spec §11 the directory layout
 * is `.evolving/prompts/` for the default tag and `.evolving/<tag>/prompts/`
 * for non-default tags; the orchestrator passes the resolved path here
 * (from `resolveTagPaths`).
 *
 * Existing files are **preserved** — humans evolve these prompts over
 * time, so a re-run of `init` (or a manual re-scaffold) must never blow
 * away the user's edits. The function returns which files it wrote so
 * the CLI can surface a "wrote / kept" summary.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PROMPT_FILES } from "../agent-runtime/default-prompts.js";

export interface ScaffoldResult {
  /** Files written this call (did not exist before). */
  written: string[];
  /** Files kept untouched because they already existed. */
  kept: string[];
}

export async function scaffoldPrompts(promptsDir: string): Promise<ScaffoldResult> {
  await mkdir(promptsDir, { recursive: true });
  const written: string[] = [];
  const kept: string[] = [];
  for (const [name, content] of Object.entries(PROMPT_FILES)) {
    const path = join(promptsDir, name);
    if (existsSync(path)) {
      kept.push(name);
      continue;
    }
    await writeFile(path, content, "utf8");
    written.push(name);
  }
  return { written, kept };
}
