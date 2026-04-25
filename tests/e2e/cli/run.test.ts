import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import { initCommand } from "../../../src/cli/init.js";
import { runCommand } from "../../../src/cli/run.js";

function runSync(cwd: string, cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`[${cmd} ${args.join(" ")}] failed: ${r.stdout}\n${r.stderr}`);
  }
}

async function withInitedRepo(
  fn: (cwd: string) => Promise<void>,
  opts: { tag?: string; testCommand?: string } = {},
): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-cli-run-"));
  try {
    runSync(cwd, "git", ["init", "-q", "-b", "main"]);
    runSync(cwd, "git", ["config", "--local", "user.email", "t@t.local"]);
    runSync(cwd, "git", ["config", "--local", "user.name", "T"]);
    runSync(cwd, "git", ["config", "--local", "commit.gpgsign", "false"]);
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

    await initCommand({ cwd, tag: opts.tag }, { print: () => {} });

    // Replace the default `npm test` command with a passing shell script.
    const testScript = "test.sh";
    writeFileSync(
      join(cwd, testScript),
      `#!/bin/sh
echo "5 pass"
echo "All files | 95 |"
exit 0
`,
    );
    runSync(cwd, "chmod", ["+x", testScript]);
    const cfgPath = join(cwd, "evolving.config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.testing.command = opts.testCommand ?? "sh test.sh";
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    // Commit the changes so the working tree stays clean.
    runSync(cwd, "git", ["add", "."]);
    runSync(cwd, "git", ["commit", "-q", "-m", "scaffold"]);

    await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

const idleScout = { kind: "idle", learnings: "nothing surfaced this cycle." };

function fakeIdleRuntime(): AgentRuntime {
  return {
    async run(_opts: AgentRunOptions): Promise<AgentResult> {
      return {
        output: JSON.stringify(idleScout),
        tokensUsed: 100,
        durationMs: 50,
        status: "ok",
      };
    },
  };
}

const noopSignals = () => () => {};

describe("runCommand — preflight", () => {
  test("aborts with branch-error when not on evolving/<tag>", async () => {
    await withInitedRepo(async (cwd) => {
      runSync(cwd, "git", ["checkout", "-q", "main"]);
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("branch-error");
      if (r.kind === "branch-error") {
        expect(r.reason).toContain("evolving/main");
      }
    });
  });

  test("aborts with dirty-tree when working tree has uncommitted changes", async () => {
    await withInitedRepo(async (cwd) => {
      writeFileSync(join(cwd, "scratch.txt"), "uncommitted");
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("dirty-tree");
    });
  });

  test("aborts with config-error when evolving.config.json is missing", async () => {
    await withInitedRepo(async (cwd) => {
      rmSync(join(cwd, "evolving.config.json"));
      runSync(cwd, "git", ["add", "-A"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "remove config"]);
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("config-error");
    });
  });
});

describe("runCommand — single-cycle (--once)", () => {
  test("runs one idle cycle and writes it to the log", async () => {
    await withInitedRepo(async (cwd) => {
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      if (r.kind === "ok") expect(r.cyclesRan).toBe(1);

      const logPath = join(cwd, "evolving.log.jsonl");
      expect(existsSync(logPath)).toBe(true);
      const logged = readFileSync(logPath, "utf8").trim().split("\n");
      expect(logged).toHaveLength(1);
      const entry = JSON.parse(logged[0] ?? "{}");
      expect(entry.status).toBe("idle");
      expect(entry.cycle).toBe(1);
      expect(lines.some((l) => l.includes("cycle 1"))).toBe(true);
    });
  });

  test("releases the lock on exit", async () => {
    await withInitedRepo(async (cwd) => {
      const { io } = captureIO();
      await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(existsSync(join(cwd, ".evolving/lock"))).toBe(false);
    });
  });
});

describe("runCommand — loop safety caps", () => {
  test("exits with stopped after maxCyclesWithoutProgress consecutive non-keep cycles", async () => {
    await withInitedRepo(async (cwd) => {
      // Tighten the cap to 2 so we don't burn time.
      const cfgPath = join(cwd, "evolving.config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxCyclesWithoutProgress = 2;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", "evolving.config.json"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "tighten cap"]);

      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );

      expect(r.kind).toBe("stopped");
      if (r.kind === "stopped") {
        expect(r.cyclesRan).toBe(2);
        expect(r.reason).toContain("without a keep");
      }
      expect(lines.some((l) => l.includes("cycle 1"))).toBe(true);
      expect(lines.some((l) => l.includes("cycle 2"))).toBe(true);
    });
  });

  test("exits with stopped when lifetime tokens hit safety.maxTotalTokens", async () => {
    await withInitedRepo(async (cwd) => {
      const cfgPath = join(cwd, "evolving.config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.safety.maxTotalTokens = 50; // very small
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      runSync(cwd, "git", ["add", "evolving.config.json"]);
      runSync(cwd, "git", ["commit", "-q", "-m", "tighten lifetime cap"]);

      const { io } = captureIO();
      const r = await runCommand(
        { cwd },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime, // 100 tokens per idle cycle > 50 cap
          installSignalHandlers: noopSignals,
        },
      );

      expect(r.kind).toBe("stopped");
      if (r.kind === "stopped") {
        expect(r.cyclesRan).toBe(1);
        expect(r.reason).toContain("token cap");
      }
    });
  });
});

describe("runCommand — lockfile contention", () => {
  test("aborts with lock-held when another live PID owns the lock", async () => {
    await withInitedRepo(async (cwd) => {
      // Stage a lock file pointing at the current process — we are alive,
      // so isPidAlive returns true and the lock is rejected.
      const lockPath = join(cwd, ".evolving/lock");
      runSync(cwd, "mkdir", ["-p", join(cwd, ".evolving")]);
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: process.pid, startedAt: "x", tag: "main" })}\n`,
      );
      const { io } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("lock-held");
    });
  });

  test("recovers a stale lock (dead PID) with a warning and proceeds", async () => {
    await withInitedRepo(async (cwd) => {
      // PID 99999999 is very-likely-dead on any reasonable system.
      const lockPath = join(cwd, ".evolving/lock");
      runSync(cwd, "mkdir", ["-p", join(cwd, ".evolving")]);
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: 99_999_999, startedAt: "x", tag: "main" })}\n`,
      );
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd, once: true },
        {
          print: io.print,
          runtimeFactory: fakeIdleRuntime,
          installSignalHandlers: noopSignals,
        },
      );
      expect(r.kind).toBe("ok");
      expect(lines.some((l) => l.includes("stale lockfile"))).toBe(true);
    });
  });
});

describe("runCommand — signal handling", () => {
  test("SIGINT mid-run resets to checkpoint, releases lock, and stops the loop", async () => {
    await withInitedRepo(async (cwd) => {
      let captured: { onSignal: (s: NodeJS.Signals) => Promise<void> } | null = null;
      const installSignals = (h: { onSignal: (s: NodeJS.Signals) => Promise<void> }) => {
        captured = h;
        return () => {};
      };

      // Runtime returns idle. We fire SIGINT after the first cycle, before
      // the loop reads history for the next iteration. The handler resets
      // (no-op since the cycle was idle) and releases the lock; the loop
      // observes `interrupted` and exits cleanly.
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          // Fire the signal during the first agent call — the cycle is
          // already past `getCurrentCommitHash`, so currentCheckpoint is set.
          if (captured) {
            // Schedule the handler to run after this microtask resolves so
            // the cycle's state is fully wired before the reset attempt.
            setImmediate(() => {
              if (captured) void captured.onSignal("SIGINT");
            });
          }
          return {
            output: JSON.stringify(idleScout),
            tokensUsed: 100,
            durationMs: 50,
            status: "ok",
          };
        },
      };

      const { io } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );
      // The loop ran one cycle, the SIGINT handler set `interrupted`, and the
      // next iteration check exited the while.
      expect(r.kind).toBe("ok");
      // Lock file was released by the handler (and again by `finally`).
      expect(existsSync(join(cwd, ".evolving/lock"))).toBe(false);
    });
  });

  test("re-entrant signal: a second SIGINT does not race a second reset", async () => {
    await withInitedRepo(async (cwd) => {
      let captured: { onSignal: (s: NodeJS.Signals) => Promise<void> } | null = null;
      const installSignals = (h: { onSignal: (s: NodeJS.Signals) => Promise<void> }) => {
        captured = h;
        return () => {};
      };
      const runtime: AgentRuntime = {
        async run(_opts: AgentRunOptions): Promise<AgentResult> {
          if (captured) {
            // Fire SIGINT twice in quick succession.
            void captured.onSignal("SIGINT");
            void captured.onSignal("SIGINT");
          }
          return {
            output: JSON.stringify(idleScout),
            tokensUsed: 100,
            durationMs: 50,
            status: "ok",
          };
        },
      };
      const { io, lines } = captureIO();
      const r = await runCommand(
        { cwd },
        { print: io.print, runtimeFactory: () => runtime, installSignalHandlers: installSignals },
      );
      expect(r.kind).toBe("ok");
      // Only one "received SIGINT" message — the re-entrancy guard tripped
      // on the second invocation.
      const received = lines.filter((l) => l.includes("received SIGINT"));
      expect(received).toHaveLength(1);
    });
  });
});
