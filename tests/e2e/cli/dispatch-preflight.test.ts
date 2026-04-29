/**
 * Spawn-level coverage for the dispatcher-side preflight in `src/cli.ts`.
 *
 * Every evolving command operates inside an initialized project, which is
 * a git repo by construction — so the preflight runs once in the dispatcher
 * for every command, not per-command. These tests spawn the actual CLI in
 * a non-git tmpdir to verify the wiring; the helper `assertInsideGitWorkTree`
 * itself is unit-tested in `tests/integration/git/run-git.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertInsideTmpdir, sanitizedGitEnv } from "../../helpers/temp-git-repo.js";

const CLI_ENTRY = resolve(import.meta.dir, "../../../src/cli.ts");

function runCli(cwd: string, args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync("bun", [CLI_ENTRY, ...args], {
    cwd,
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  return { status: r.status, stderr: r.stderr };
}

describe("CLI dispatcher — git-repo preflight", () => {
  for (const command of ["init", "merge", "run", "history", "retrospect"] as const) {
    test(`${command}: exits 1 with friendly message when cwd is not a git repo`, () => {
      const cwd = mkdtempSync(join(tmpdir(), `evolving-dispatch-${command}-`));
      assertInsideTmpdir(cwd);
      try {
        const { status, stderr } = runCli(cwd, [command]);
        expect(status).toBe(1);
        expect(stderr).toContain(`${command} aborted`);
        expect(stderr).toContain("not inside a git repository");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
});
