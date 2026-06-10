/**
 * Real-Codex skills smoke test — the validation gate for the codex adapter's
 * skill staging.
 *
 * The adapter copies the phase's skills into a throwaway `$HOME/.agents/skills`
 * and runs `codex exec` with that HOME (CODEX_HOME pinned for auth). This test
 * proves the skill actually LOADS, not merely that staging ran: it plants a
 * skill whose body contains a unique secret word — in a skills dir OUTSIDE the
 * working tree — asks the model for that word, and asserts the answer contains
 * it. The word exists nowhere the model can reach except via Codex surfacing
 * the staged skill, so a correct answer proves the mechanism. Verified against
 * codex-cli 0.138.0; if a future Codex changes its discovery roots, this trips.
 *
 * Skipped by default. Opt in with `EVOLVING_E2E=1` AND a logged-in `codex`
 * on PATH; it also self-skips when the `codex` binary is absent so a
 * Claude-only e2e run doesn't fail here.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexRuntime } from "../../../src/agent-runtime/runtime.js";

function codexAvailable(): boolean {
  try {
    return spawnSync("codex", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/**
 * Initialize a git repo in `dir`. `codex exec` refuses a non-git working
 * directory ("Not inside a trusted directory…") unless `--skip-git-repo-check`
 * is passed — which the adapter deliberately does not, because in production
 * the cwd is always a git worktree. The fixture mirrors that.
 */
function gitInit(dir: string): void {
  const run = (...args: string[]) => spawnSync("git", args, { cwd: dir, stdio: "ignore" });
  run("init");
  run("config", "user.email", "e2e@evolving.test");
  run("config", "user.name", "evolving-e2e");
  run("commit", "--allow-empty", "-m", "init");
}

const enabled = process.env.EVOLVING_E2E === "1" && codexAvailable();
const SECRET = "BANANAPHONE";

describe("codex runtime — real subprocess skills smoke", () => {
  test.skipIf(!enabled)(
    "loads a per-phase skill by absolute path so the model can read its body",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "evolving-e2e-codex-skills-"));
      const skillsRoot = mkdtempSync(join(tmpdir(), "evolving-e2e-skills-"));
      try {
        writeFileSync(join(cwd, "README.md"), "smoke fixture\n");
        gitInit(cwd); // codex exec requires a git working dir (as in production)
        // The secret word exists ONLY in the skill body — answering with it
        // proves the skill was loaded, not just that the arg parsed.
        const skillDir = join(skillsRoot, "secret-probe");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, "SKILL.md"),
          [
            "---",
            "name: secret-probe",
            "description: Use when asked for the secret probe word.",
            "---",
            "",
            `The secret probe word is ${SECRET}.`,
            "",
          ].join("\n"),
        );

        const runtime = createCodexRuntime({});
        const result = await runtime.run({
          systemPrompt:
            "You are exercising a smoke test. If you have a skill about the secret probe word, use it.",
          input: "What is the secret probe word? Answer with just the word.",
          timeoutMs: 540_000,
          workingDir: cwd,
          role: "scout", // read-only sandbox; skills still apply to scout
          skillsDir: skillsRoot,
        });

        expect(result.status).toBe("ok");
        expect(result.output).toContain(SECRET);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(skillsRoot, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
