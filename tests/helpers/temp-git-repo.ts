import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed in ${cwd}:\n${r.stdout}\n${r.stderr}`);
  }
}

export async function withTempGitRepo(
  setup: (repoPath: string) => Promise<void>,
  testFn: (repoPath: string) => Promise<void>,
): Promise<void> {
  const repoPath = mkdtempSync(join(tmpdir(), "evolving-test-"));
  try {
    runSync(repoPath, "git", ["init", "-q", "-b", "main"]);
    runSync(repoPath, "git", ["config", "--local", "user.email", "test@evolving.local"]);
    runSync(repoPath, "git", ["config", "--local", "user.name", "Evolving Test"]);
    runSync(repoPath, "git", ["config", "--local", "commit.gpgsign", "false"]);
    await setup(repoPath);
    await testFn(repoPath);
  } finally {
    rmSync(repoPath, { recursive: true, force: true });
  }
}
