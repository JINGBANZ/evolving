import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { defaultPrompts, type InitPrompts, initCommand } from "../../../src/cli/init.js";
import { assertInsideTmpdir, sanitizedGitEnv } from "../../helpers/temp-git-repo.js";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: sanitizedGitEnv(),
  });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

async function withRepo(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-init-"));
  assertInsideTmpdir(cwd);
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

/** A non-interactive prompt seam for tests — returns canned answers. */
function fixedPrompts(
  answers: { goal?: string; backend?: string; text?: (q: string) => string } = {},
): InitPrompts {
  return {
    goal: () => Promise.resolve(answers.goal ?? "Test goal."),
    backend: () => Promise.resolve(answers.backend ?? "claude-cli"),
    // Fail loud rather than returning "" — a backend that needs `text` but
    // didn't get a handler should crash the test, not silently route into
    // its empty-input rejection branch.
    text: (q) =>
      answers.text
        ? Promise.resolve(answers.text(q))
        : Promise.reject(new Error(`fixedPrompts.text was called (${q}) but no handler provided`)),
  };
}

describe("initCommand", () => {
  test("default tag — writes config, creates evolving/main branch, scaffolds prompts", async () => {
    await withRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await initCommand({ cwd, prompts: fixedPrompts() }, io);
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
      const r = await initCommand({ cwd, tag: "perf", prompts: fixedPrompts() }, io);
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
      await initCommand({ cwd, prompts: fixedPrompts() }, io);
      // Mutate the user's config to verify it's preserved.
      writeFileSync(join(cwd, "evolving.config.json"), '{"version":1,"goal":"USER EDIT"}');

      // Second call must not invoke prompts (config already exists, no --reinit).
      const promptCalls: string[] = [];
      const failingPrompts: InitPrompts = {
        goal: () => {
          promptCalls.push("goal");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
        backend: () => {
          promptCalls.push("backend");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
        text: () => {
          promptCalls.push("text");
          return Promise.reject(new Error("must not prompt when config exists"));
        },
      };

      const { io: io2, lines } = captureIO();
      const r2 = await initCommand({ cwd, prompts: failingPrompts }, io2);
      expect(r2.kind).toBe("ok");
      expect(promptCalls).toHaveLength(0);
      const cfg = readFileSync(join(cwd, "evolving.config.json"), "utf8");
      expect(cfg).toContain("USER EDIT");
      expect(lines.some((l) => l.includes("kept existing"))).toBe(true);
    });
  });

  test("--reinit overwrites the config but never the prompt files", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd, prompts: fixedPrompts({ goal: "First goal" }) }, io);
      const promptPath = join(cwd, ".evolving/prompts/scout.md");
      writeFileSync(promptPath, "USER-EDITED PROMPT");
      writeFileSync(join(cwd, "evolving.config.json"), '{"version":1,"goal":"USER EDIT"}');

      const { io: io2 } = captureIO();
      await initCommand({ cwd, reinit: true, prompts: fixedPrompts({ goal: "Reinit goal" }) }, io2);

      // Config was re-written from the new prompt answers.
      const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
      expect(cfg.runtime.backend).toBe("claude-cli");
      expect(cfg.goal).toBe("Reinit goal");
      // Prompt was preserved.
      expect(readFileSync(promptPath, "utf8")).toBe("USER-EDITED PROMPT");
    });
  });

  test("does not duplicate .gitignore entries on second run", async () => {
    await withRepo(async (cwd) => {
      const { io } = captureIO();
      await initCommand({ cwd, prompts: fixedPrompts() }, io);
      await initCommand({ cwd, prompts: fixedPrompts() }, io);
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
      await initCommand({ cwd, prompts: fixedPrompts() }, io);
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
      await initCommand({ cwd, prompts: fixedPrompts() }, io2);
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

  describe("interactive flow", () => {
    test("stores the prompted goal in the written config", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({ goal: "Make the test runner faster." });
        const r = await initCommand({ cwd, prompts }, io);
        expect(r.kind).toBe("ok");

        const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
        expect(cfg.goal).toBe("Make the test runner faster.");
      });
    });

    test("uses the safe-defaults boundaries preset (user edits config later)", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        await initCommand({ cwd, prompts: fixedPrompts() }, io);

        const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
        expect(cfg.boundaries.allowDelete).toBe(false);
        expect(cfg.boundaries.allowedCommands).toEqual([]);
        expect(cfg.boundaries.protectedPaths).toEqual([]);
        expect(cfg.boundaries.allowedFileExtensions).toContain(".ts");
        expect(cfg.boundaries.allowedFileExtensions).toContain(".md");
        expect(cfg.boundaries.testFilePatterns.length).toBeGreaterThan(0);
      });
    });

    test("rejects an empty goal", async () => {
      // `goal: z.string().min(1)` in the config schema; surface the error
      // before writing the config rather than producing an invalid file.
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts: InitPrompts = {
          goal: () => Promise.resolve("   "),
          backend: () => Promise.resolve("claude-cli"),
          text: () => Promise.resolve(""),
        };
        const r = await initCommand({ cwd, prompts }, io);
        expect(r.kind).toBe("input-error");
        // No config written.
        expect(existsSync(join(cwd, "evolving.config.json"))).toBe(false);
      });
    });

    test("uses the selected backend (claude-cli)", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({ backend: "claude-cli" });
        await initCommand({ cwd, prompts }, io);

        const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
        expect(cfg.runtime.backend).toBe("claude-cli");
        expect(cfg.runtime.model).toBeUndefined();
      });
    });

    test("scaffolds an ai-sdk config with the prompted model id", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({
          backend: "ai-sdk",
          text: () => "anthropic/claude-sonnet-4.5",
        });
        const r = await initCommand({ cwd, prompts }, io);
        expect(r.kind).toBe("ok");

        const cfg = JSON.parse(readFileSync(join(cwd, "evolving.config.json"), "utf8"));
        expect(cfg.runtime.backend).toBe("ai-sdk");
        expect(cfg.runtime.model).toBe("anthropic/claude-sonnet-4.5");
        expect(cfg.runtime.timeoutMinutes).toBe(15);
        expect(cfg.runtime.timeBudget).toEqual({ scout: 3, worker: 9, gatekeeper: 3 });
      });
    });

    test("rejects an empty model id for ai-sdk", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts = fixedPrompts({ backend: "ai-sdk", text: () => "   " });
        const r = await initCommand({ cwd, prompts }, io);
        expect(r.kind).toBe("input-error");
        expect(existsSync(join(cwd, "evolving.config.json"))).toBe(false);
      });
    });

    test("rejects an unknown runtime backend", async () => {
      await withRepo(async (cwd) => {
        const { io } = captureIO();
        const prompts: InitPrompts = {
          goal: () => Promise.resolve("test goal"),
          backend: () => Promise.resolve("not-a-real-backend"),
          text: () => Promise.resolve(""),
        };
        const r = await initCommand({ cwd, prompts }, io);
        expect(r.kind).toBe("input-error");
        expect(existsSync(join(cwd, "evolving.config.json"))).toBe(false);
      });
    });
  });

  test("defaultPrompts — empty backend reply accepts the lone supported default", async () => {
    const input = new PassThrough();
    const output = new Writable({ write: (_c, _e, cb) => cb() });
    const prompts = defaultPrompts(input, output);

    // Each question() call waits on the next line — write after attaching the
    // pending awaitable, mirroring `defaultConfirm`'s test pattern in merge.test.ts.
    const goalPromise = prompts.goal();
    input.write("Make tests faster.\n");
    const goal = await goalPromise;

    const backendPromise = prompts.backend();
    input.write("\n");
    const backend = await backendPromise;

    expect(goal).toBe("Make tests faster.");
    expect(backend).toBe("claude-cli");
  });

  test("defaultPrompts — explicit backend choice is returned as-typed", async () => {
    const input = new PassThrough();
    const output = new Writable({ write: (_c, _e, cb) => cb() });
    const prompts = defaultPrompts(input, output);

    const goalPromise = prompts.goal();
    input.write("any goal\n");
    expect(await goalPromise).toBe("any goal");

    const backendPromise = prompts.backend();
    input.write("claude-cli\n");
    expect(await backendPromise).toBe("claude-cli");
    prompts.dispose?.();
  });

  test("immediate EOF on stdin during init — input-error, dispose releases the readline", async () => {
    // EOF before the goal answers must surface as an `input-error` and the
    // command must not hang. The dispose seam is what guarantees readline
    // cleanup when `goal()` rejects mid-session.
    await withRepo(async (cwd) => {
      const input = new PassThrough();
      const output = new Writable({ write: (_c, _e, cb) => cb() });
      const prompts = defaultPrompts(input, output);
      input.end(); // EOF — no answers will ever arrive.

      const { io } = captureIO();
      const r = await initCommand({ cwd, prompts }, io);
      expect(r.kind).toBe("input-error");
      // No config written.
      expect(existsSync(join(cwd, "evolving.config.json"))).toBe(false);
    });
  });
});
