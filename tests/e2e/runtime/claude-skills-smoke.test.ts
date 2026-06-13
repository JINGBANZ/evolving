/**
 * Real-Claude-Code skills smoke test — validation gate for the claude-code
 * adapter's skill staging.
 *
 * The adapter copies the phase's skills into a throwaway `<dir>/.claude/skills`
 * and passes `--add-dir <dir>`. Claude Code discovers skills under an added
 * directory and surfaces them to the model in headless `-p` mode. This test
 * plants a uniquely-named skill (in a skills dir OUTSIDE the working tree),
 * asks the model to list its available skills, and asserts the unique name
 * appears — proving the staged skill was surfaced through the adapter, not the
 * system prompt. Verified against Claude Code v2.1.170.
 *
 * Skipped by default. Opt in with `EVOLVING_E2E=1` AND a logged-in `claude`
 * on PATH; self-skips when the binary is absent.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCodeRuntime } from "../../../src/agent-runtime/runtime.js";

function claudeAvailable(): boolean {
  try {
    return spawnSync("claude", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

const enabled = process.env.EVOLVING_E2E === "1" && claudeAvailable();
const UNIQUE_SKILL = "zzz-evolving-e2e-probe";

describe("claude-code runtime — real subprocess skills smoke", () => {
  test.skipIf(!enabled)(
    "stages a per-phase skill so the model can see it among its skills",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "evolving-e2e-claude-cwd-"));
      const skillsRoot = mkdtempSync(join(tmpdir(), "evolving-e2e-claude-skills-"));
      try {
        writeFileSync(join(cwd, "README.md"), "smoke fixture\n");
        const skillDir = join(skillsRoot, UNIQUE_SKILL);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, "SKILL.md"),
          [
            "---",
            `name: ${UNIQUE_SKILL}`,
            "description: A uniquely-named evolving e2e probe skill.",
            "---",
            "",
            "probe body",
            "",
          ].join("\n"),
        );

        const runtime = createClaudeCodeRuntime({ allowedDomains: ["api.anthropic.com"] });
        const result = await runtime.run({
          systemPrompt: "You are exercising a smoke test.",
          // Deliberately does NOT name the skill, so a pass means the catalog
          // actually surfaced it (not that the model parroted the prompt).
          input: "List the exact names of every skill currently available to you, comma-separated.",
          timeoutMs: 240_000,
          workingDir: cwd,
          role: "scout", // read-only sandbox; skills still apply to scout
          skillsDir: skillsRoot,
        });

        expect(result.status).toBe("ok");
        expect(result.output).toContain(UNIQUE_SKILL);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(skillsRoot, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
