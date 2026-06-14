/**
 * Per-phase skill staging, shared by the `codex` and `claude-code` adapters.
 *
 * Neither backend exposes a flag to load a skill from an arbitrary directory;
 * both only scan fixed **discovery roots**. So to put evolving's per-phase
 * skills (`.evolving/skills/<phase>/<name>/SKILL.md`) in front of the model we
 * copy them into a throwaway temp directory laid out the way the backend
 * scans, then point the backend at that temp dir for the run:
 *   - codex   → `<temp>/skills/`, exposed via `CODEX_HOME=<temp>` (the adapter
 *               also symlinks the real codex home in for auth; `HOME` stays real).
 *   - claude  → `<temp>/.claude/skills/`, exposed via `--add-dir <temp>`.
 * The temp dir lives outside the worktree, so nothing is staged into the
 * agent's working tree (ADR 028's clean-worktree invariant holds), and it is
 * removed after the run. Verified against codex-cli 0.138.0 and Claude Code
 * v2.1.170: a skill staged this way is surfaced to the model in headless mode.
 *
 * See [ADR 035](../../wiki/decisions/035-skills-per-phase-convention.md).
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface StagedSkills {
  /**
   * The throwaway temp directory to expose to the backend (the `CODEX_HOME`
   * for codex; the `--add-dir` target for claude). The staged skills live
   * under `<dir>/<subdir>/<name>/`.
   */
  dir: string;
  /** Remove the temp directory. Call from a `finally` after the agent run. */
  cleanup: () => void;
}

/**
 * Copy every skill under `skillsDir` into a fresh temp directory at
 * `<temp>/<subdir>/<name>/`. A "skill" is a real subdirectory containing a
 * `SKILL.md` (`<name>/SKILL.md`); symlinked dirs report as non-dir Dirents and
 * are skipped. Skills are **copied**, not symlinked, so the backend's loader
 * sees plain files regardless of how it treats links.
 *
 * Returns `null` when there is no skills dir, it is absent, or it holds no
 * skills — the common case until a user drops a skill in — so the caller adds
 * nothing to a default run and creates no temp dir.
 */
export function stageSkills(skillsDir: string | undefined, subdir: string): StagedSkills | null {
  if (skillsDir === undefined || !existsSync(skillsDir)) return null;
  let names: string[];
  try {
    names = readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(skillsDir, d.name, "SKILL.md")))
      .map((d) => d.name);
  } catch {
    // A skills root that races away between existsSync and readdir is treated
    // as "no skills" — never fail an agent run over a discovery hiccup.
    return null;
  }
  if (names.length === 0) return null;

  const dir = mkdtempSync(join(tmpdir(), "evolving-skills-"));
  try {
    const root = join(dir, subdir);
    mkdirSync(root, { recursive: true });
    for (const name of names) {
      cpSync(join(skillsDir, name), join(root, name), { recursive: true });
    }
  } catch {
    // If the temp dir is created but population fails partway (disk full, a
    // weird skill file), remove it here — the caller only learns about the
    // temp dir via the returned handle, so a throw would orphan it. Degrade
    // to "no skills" rather than fail the agent run.
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
