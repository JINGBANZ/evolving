/**
 * Real-Codex skills smoke test — the validation gate for ADR 033's open risk.
 *
 * `buildCodexSkillsArgs` emits `-c skills.config=[…]` to expose per-phase
 * skills to `codex exec`. That exact lever could not be verified in the build
 * environment (no `codex` binary) and the feature has shown flag/path drift
 * across Codex versions. This test runs a real `codex exec` with a skill
 * present and asserts the invocation is ACCEPTED (status `ok`) — i.e. the
 * generated `-c` argument did not make Codex reject the run. This is a
 * tripwire for outright rejection, NOT proof the skill loaded: `-c` is a
 * generic override layer that may ignore an unknown key silently. Confirming
 * the skill actually loads needs a human eyeballing a live run. If the lever
 * differs on the installed `codex --version`, this still trips.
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

const enabled = process.env.EVOLVING_E2E === "1" && codexAvailable();

describe("codex runtime — real subprocess skills smoke", () => {
  test.skipIf(!enabled)(
    "accepts a -c skills.config invocation built from a per-phase skills dir",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "evolving-e2e-codex-skills-"));
      const skillsRoot = mkdtempSync(join(tmpdir(), "evolving-e2e-skills-"));
      try {
        writeFileSync(join(cwd, "README.md"), "smoke fixture\n");
        // A minimal valid skill the adapter will discover and pass via -c.
        const skillDir = join(skillsRoot, "smoke-skill");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
          join(skillDir, "SKILL.md"),
          [
            "---",
            "name: smoke-skill",
            "description: A no-op skill used by the evolving codex smoke test.",
            "---",
            "",
            "This skill does nothing. Its presence verifies that codex accepts the",
            "`-c skills.config` argument evolving generates.",
            "",
          ].join("\n"),
        );

        const runtime = createCodexRuntime({});
        const result = await runtime.run({
          systemPrompt: [
            "You are exercising a smoke test. Ignore your usual planning behavior.",
            "Respond with exactly this JSON literal and nothing else:",
            '{"kind":"idle","learnings":"smoke ok"}',
          ].join("\n"),
          input: "emit the JSON",
          timeoutMs: 120_000,
          workingDir: cwd,
          role: "worker",
          skillsDir: skillsRoot,
        });

        // The point of the smoke: codex did not reject the generated -c arg.
        expect(result.status).toBe("ok");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(skillsRoot, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
