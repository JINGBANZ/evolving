/**
 * Writes the four default agent system prompts into the user repo at
 * `evolving init` time. Per spec §11 the directory layout is a single
 * shared `<userRepoRoot>/.evolving/prompts/` — prompts are evolved by
 * humans and shared across all runs, so they live at the user-repo
 * level (not per-tag, not per-run) and get committed.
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
  /** Absolute path of the prompts directory written into. */
  promptsDir: string;
  /** Files written this call (did not exist before). */
  written: string[];
  /** Files kept untouched because they already existed. */
  kept: string[];
}

export async function scaffoldPrompts(userRepoRoot: string): Promise<ScaffoldResult> {
  const promptsDir = join(userRepoRoot, ".evolving", "prompts");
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
  return { promptsDir, written, kept };
}
