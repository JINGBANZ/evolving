import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Strip GIT_* env vars inherited from a parent git invocation (e.g. a
// pre-push hook). Without this, `git init` and `git commit` here would
// silently target the outer repo's gitdir/index, corrupting the calling
// repository.
const GIT_ENV_VARS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
] as const;

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of GIT_ENV_VARS_TO_STRIP) delete env[key];
  return env;
}

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8", env: sanitizedEnv() });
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
