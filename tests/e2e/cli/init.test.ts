import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initCommand } from "../../../src/cli/init.js";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

async function withRepo(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-init-"));
  try {
    runSync(cwd, "git", ["init", "-q", "-b", "main"]);
    runSync(cwd, "git", ["config", "--local", "user.email", "t@t.local"]);
    runSync(cwd, "git", ["config", "--local", "user.name", "T"]);
    runSync(cwd, "git", ["config", "--local", "commit.gpgsign", "false"]);
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);
    await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

describe("initCommand", () => {
  test("default tag — writes config, creates evolving/main branch, scaffolds prompts", async () => {
    await withRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await initCommand({ cwd }, io);
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") {
        expect(r.tag).toBe("main");
        expect(r.branch).toBe("evolving/main");
      }

      // Config exists with the expected version literal.
      const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
      expect(cfg.version).toBe(1);
      expect(cfg.runtime.backend).toBe("claude-cli");

      // Branch checked out.
      const branch = spawnSync("git", ["branch", "--show-current"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      expect(branch).toBe("evolving/main");

      // Prompts scaffolded.
      expect(existsSync(join(cwd, ".evolving/prompts/scout.md"))).toBe(true);
      expect(existsSync(join(cwd, ".evolving/prompts/worker.md"))).toBe(true);
      expect(existsSync(join(cwd, ".evolving/prompts/gatekeeper.md"))).toBe(true);
      expect(existsSync(join(cwd, ".evolving/prompts/retrospector.md"))).toBe(true);

      // .gitignore contains the evolving block.
      const gitignore = readFileSync(join(cwd, ".gitignore"), "utf8");
      expect(gitignore).toContain("evolving.log.jsonl");
      expect(gitignore).toContain(".evolving/lock");

      expect(lines.some((l) => l.includes("on branch evolving/main"))).toBe(true);
    });
  });

  test("named tag — namespaces prompts under .evolving/<tag>/prompts/", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      const r = await initCommand({ cwd, tag: "perf" }, io);
      expect(r.kind).toBe("ok");
      expect(existsSync(join(cwd, ".evolving/perf/prompts/scout.md"))).toBe(true);
      expect(existsSync(join(cwd, ".evolving/prompts/scout.md"))).toBe(false);
      expect(
        spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).stdout.trim(),
      ).toBe("evolving/perf");
    });
  });

  test("idempotent — re-running keeps the existing config and prompts", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd }, io);
      // Mutate the user's config to verify it's preserved.
      writeFileSync(join(cwd, "evolving.config.json"), '{"version":1,"goal":"USER EDIT"}');

      const { io: io2, lines } = captureIO();
      const r2 = await initCommand({ cwd }, io2);
      expect(r2.kind).toBe("ok");
      const cfg = readFileSync(join(cwd, "evolving.config.json"), "utf8");
      expect(cfg).toContain("USER EDIT");
      expect(lines.some((l) => l.includes("kept existing"))).toBe(true);
    });
  });

  test("--reinit overwrites the config but never the prompt files", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd }, io);
      const promptPath = join(cwd, ".evolving/prompts/scout.md");
      writeFileSync(promptPath, "USER-EDITED PROMPT");
      writeFileSync(join(cwd, "evolving.config.json"), '{"version":1,"goal":"USER EDIT"}');

      const { io: io2 } = captureIO();
      await initCommand({ cwd, reinit: true }, io2);

      // Config was overwritten back to the default template.
      const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
      expect(cfg.runtime.backend).toBe("claude-cli");
      // Prompt was preserved.
      expect(readFileSync(promptPath, "utf8")).toBe("USER-EDITED PROMPT");
    });
  });

  test("does not duplicate .gitignore entries on second run", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd }, io);
      await initCommand({ cwd }, io);
      const gitignore = readFileSync(join(cwd, ".gitignore"), "utf8");
      const hits = gitignore.split("\n").filter((l) => l.trim() === "evolving.log.jsonl");
      expect(hits).toHaveLength(1);
    });
  });

  test("re-initialization on existing evolving/<tag> branch preserves committed history", async () => {
    // First init creates the branch + scaffold-commit. Second init must not
    // clobber prior commits (e.g. by re-creating the branch). It also must
    // be a no-op for the scaffold commit if nothing changed.
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd }, io);
      const firstHead = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      // Add a hand-edited commit on top.
      writeFileSync(join(cwd, ".evolving/prompts/scout.md"), "USER EDIT");
      runSync(cwd, "git", ["add", ".evolving/prompts/scout.md"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "human prompt edit"]);
      const secondHead = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      expect(secondHead).not.toBe(firstHead);

      // Second init.
      const { io: io2 } = captureIO();
      await initCommand({ cwd }, io2);
      const thirdHead = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      // No new commits: the human edit is still the tip.
      expect(thirdHead).toBe(secondHead);
      // Human's prompt edit is preserved.
      expect(readFileSync(join(cwd, ".evolving/prompts/scout.md"), "utf8")).toBe("USER EDIT");
    });
  });
});
