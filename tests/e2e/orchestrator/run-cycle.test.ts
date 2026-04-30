import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import type { AgentRole, ToolsetPaths } from "../../../src/agent-runtime/toolset.js";
import { runCycle } from "../../../src/orchestrator/run-cycle.js";
import type { Config } from "../../../src/schema/config.js";
import type { CycleEntry } from "../../../src/schema/log-entry.js";
import { assertInsideTmpdir, sanitizedGitEnv } from "../../helpers/temp-git-repo.js";

/**
 * End-to-end harness for runCycle. We spin up a real temp git repo (the
 * cycle calls `git rev-parse`, `git diff`, and `git reset --hard`), but
 * stub out every other moving part — the agent runtime, the test command,
 * the metrics commands. Each test injects a script of agent responses
 * that the fake runtime drains in order; the test command is wired to a
 * tiny shell script in the temp repo so we control exit codes + output
 * deterministically.
 */

interface AgentRespHandler {
  match: (opts: AgentRunOptions) => boolean;
  result: AgentResult;
}

function fakeRuntime(handlers: AgentRespHandler[]): {
  runtime: AgentRuntime;
  calls: AgentRunOptions[];
} {
  const calls: AgentRunOptions[] = [];
  const runtime: AgentRuntime = {
    async run(opts: AgentRunOptions) {
      calls.push(opts);
      const h = handlers.find((x) => x.match(opts));
      if (!h) throw new Error(`fake runtime: no handler matched call ${calls.length}`);
      return h.result;
    },
  };
  return { runtime, calls };
}

function rolePromptForTool(opts: AgentRunOptions): AgentRole | null {
  const names = opts.tools.map((t) => t.name);
  if (names.includes("writeFile")) return "worker";
  if (names.includes("readLog")) return "retrospector";
  // Scout vs Gatekeeper share the same toolset; disambiguate by the
  // input string, which the cycle loop tags with role-specific markers.
  if (opts.input.includes("Goal:") && opts.input.includes("Baseline test results")) return "scout";
  if (opts.input.includes("## Task under review")) return "gatekeeper";
  return null;
}

function ok(role: AgentRole, output: object, tokensUsed = 100): AgentRespHandler {
  return {
    match: (o) => rolePromptForTool(o) === role,
    result: {
      output: JSON.stringify(output),
      tokensUsed,
      durationMs: 50,
      status: "ok",
    },
  };
}

function timeout(role: AgentRole): AgentRespHandler {
  return {
    match: (o) => rolePromptForTool(o) === role,
    result: { output: "", tokensUsed: 0, durationMs: 100, status: "timeout" },
  };
}

const validScout = (overrides: Record<string, unknown> = {}) => ({
  kind: "task",
  what: "Add empty-input regression test for parser",
  why: "Empty input crashed in production last week",
  where: ["src/parser/index.ts"],
  successCriteria: "Parser handles empty input without throwing.",
  scopeJustification: "single function, ~15 lines",
  generalizable: true,
  ...overrides,
});

const idleScout = { kind: "idle", learnings: "nothing impactful surfaced this cycle." };

const validWorker = { commitHash: "<placeholder>", notes: "added regression test" };

const validKeepGate = {
  status: "keep",
  reason: "criterion passes; tests stay green",
  simplification: false,
  learnings: "regression-test pattern works for parser edge cases.",
};

const validDiscardGate = {
  status: "discard",
  reason: "criterion failed: post-work tests regressed",
  simplification: false,
  learnings: "renaming X broke unrelated callers — repo-wide search next time.",
};

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    version: 1,
    goal: "Improve UX of the app",
    boundaries: {
      protectedPaths: [],
      allowedFileExtensions: [".ts", ".js"],
      allowDelete: false,
      allowedCommands: [],
      testFilePatterns: ["**/*.test.ts", "**/*.test.js"],
    },
    testing: { command: "sh test.sh", coverageThreshold: 80 },
    runtime: {
      backend: "claude-cli",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    },
    safety: {
      maxCyclesWithoutProgress: 5,
      maxTokensPerCycle: 1_000_000,
      maxTotalTokens: 10_000_000,
    },
    retrospect: { windowSize: 20 },
    metrics: {},
    ...overrides,
  };
}

const rolePrompts: Record<AgentRole, string> = {
  scout: "scout role prompt",
  worker: "worker role prompt",
  gatekeeper: "gatekeeper role prompt",
  retrospector: "retrospector role prompt",
};

interface RepoSetup {
  /** Test command output. Default: a passing summary with full coverage. */
  testScript?: string;
  /** Whether to make a "feature" commit between checkpoint and Worker. */
  workerEdit?: boolean;
}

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

async function withCycleRepo(setup: RepoSetup, fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-cycle-"));
  assertInsideTmpdir(cwd);
  try {
    runSync(cwd, "git", ["init", "-q", "-b", "main"]);
    runSync(cwd, "git", ["config", "--local", "user.email", "test@evolving.local"]);
    runSync(cwd, "git", ["config", "--local", "user.name", "Evolving Test"]);
    runSync(cwd, "git", ["config", "--local", "commit.gpgsign", "false"]);
    // Initial commit so HEAD has a hash.
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

    const testScript =
      setup.testScript ??
      `#!/bin/sh
echo "5 pass"
echo "0 fail"
echo "All files | 95 |"
exit 0
`;
    writeFileSync(join(cwd, "test.sh"), testScript);
    runSync(cwd, "chmod", ["+x", "test.sh"]);

    if (setup.workerEdit) {
      // Simulate the Worker creating a new commit before runCycle reads HEAD.
      // We do this *outside* runCycle by hooking into the runtime's matcher,
      // but since the fake runtime doesn't actually mutate the repo, tests
      // that need a non-empty diff perform the commit beforehand using a
      // wrapper. For simplicity here, we leave workerEdit unused and rely
      // on the fake runtime's `match`+side-effect pattern in tests that need it.
    }

    await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const toolsetPaths: ToolsetPaths = {
  logPath: "/tmp/x.jsonl",
  retrospectorReadGlobs: [".evolving/prompts/*.md"],
};

function baseDeps(cwd: string, runtime: AgentRuntime, overrides: Partial<Config> = {}) {
  return {
    cwd,
    config: makeConfig(overrides),
    cycleNumber: 1,
    history: [] as CycleEntry[],
    runtime,
    rolePrompts,
    toolsetPaths,
  };
}

// -------------------------------------------------------------------- //
// Tests                                                                 //
// -------------------------------------------------------------------- //

describe("runCycle — happy path", () => {
  test("Scout idle → IdleEntry, no tests after baseline, no git mutation", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      const result = await runCycle(baseDeps(cwd, runtime));

      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      expect(result.status).toBe("idle");
      expect(after).toBe(before);
      if (result.status === "idle") {
        expect(result.learnings).toContain("nothing impactful surfaced");
      }
      expect(result.tests?.baseline).toBeDefined();
      expect(result.tests?.postWork).toBeUndefined();
    });
  });

  test("Scout → Worker → Gatekeeper keep with empty diff produces a KeepEntry", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([
        ok("scout", validScout()),
        ok("worker", validWorker, 200),
        ok("gatekeeper", validKeepGate, 80),
      ]);
      const result = await runCycle(baseDeps(cwd, runtime));

      expect(result.status).toBe("keep");
      if (result.status === "keep") {
        expect(result.task).toContain("regression test");
        expect(result.description).toContain("added regression test");
        expect(result.learnings).toContain("regression-test pattern");
        expect(result.tokens).toEqual({ scout: 100, worker: 200, gatekeeper: 80 });
        expect(result.diffStats.codeFilesChanged).toEqual([]);
        expect(result.tests?.baseline).toBeDefined();
        expect(result.tests?.postWork).toBeDefined();
        // No agent emitted a confusions field — the orchestrator omits the
        // bucket entirely rather than writing `confusions: {}`.
        expect(result.confusions).toBeUndefined();
      }
    });
  });

  test("orchestrator collects confusions per-source onto the keep entry", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([
        ok("scout", { ...validScout(), confusions: ["goal phrase 'UX' was ambiguous"] }),
        ok("worker", { ...validWorker, confusions: ["successCriteria target unclear"] }, 200),
        ok("gatekeeper", validKeepGate, 80),
      ]);
      const result = await runCycle(baseDeps(cwd, runtime));

      expect(result.status).toBe("keep");
      if (result.status === "keep") {
        expect(result.confusions?.scout).toEqual(["goal phrase 'UX' was ambiguous"]);
        expect(result.confusions?.worker).toEqual(["successCriteria target unclear"]);
        // Gatekeeper had nothing — the bucket should be omitted, not empty.
        expect(result.confusions?.gatekeeper).toBeUndefined();
      }
    });
  });

  test("Scout → Worker → Gatekeeper discard resets to checkpoint", async () => {
    await withCycleRepo({}, async (cwd) => {
      // Have the Worker handler create a real commit before returning, so
      // runCycle has something to reset.
      const calls: string[] = [];
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          calls.push(role ?? "?");
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            // Side-effect: simulate the Worker writing a tracked file + commit.
            writeFileSync(join(cwd, "feat.ts"), "export const x = 1;\n");
            runSync(cwd, "git", ["add", "feat.ts"]);
            runSync(cwd, "git", ["commit", "-q", "-m", "feat: add x"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "gatekeeper") {
            return {
              output: JSON.stringify(validDiscardGate),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };

      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle(baseDeps(cwd, runtime));
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      expect(result.status).toBe("discard");
      expect(after).toBe(before); // git reset --hard happened
      if (result.status === "discard") {
        expect(result.reason).toContain("criterion failed");
        expect(result.diffStats.codeFilesChanged).toContain("feat.ts");
      }
    });
  });
});

describe("runCycle — coverage-gated Scout constraint", () => {
  test("baseline coverage below threshold injects HARD CONSTRAINT into Scout input", async () => {
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "5 pass"
echo "All files | 50 |"
exit 0
`,
      },
      async (cwd) => {
        const { runtime, calls } = fakeRuntime([ok("scout", idleScout)]);
        const deps = baseDeps(cwd, runtime, {
          testing: { command: "sh test.sh", coverageThreshold: 80 },
        });
        await runCycle(deps);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.input).toContain("HARD CONSTRAINT");
        expect(calls[0]?.input).toContain("MUST pick a task that adds tests");
      },
    );
  });

  test("baseline coverage at/above threshold does not inject the constraint", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime, calls } = fakeRuntime([ok("scout", idleScout)]);
      await runCycle(baseDeps(cwd, runtime));
      expect(calls[0]?.input).not.toContain("HARD CONSTRAINT");
    });
  });
});

describe("runCycle — crash paths", () => {
  test("baseline test failure → CrashEntry with phase: baseline", async () => {
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "test runner exploded"
exit 2
`,
      },
      async (cwd) => {
        const { runtime, calls } = fakeRuntime([]);
        const result = await runCycle(baseDeps(cwd, runtime));
        expect(result.status).toBe("crash");
        if (result.status === "crash") {
          expect(result.phase).toBe("baseline");
          expect(result.crashReason).toBe("runtime_error");
          expect(result.error).toContain("test runner exploded");
          expect(result.learnings).toContain("test setup is broken");
        }
        expect(calls).toHaveLength(0); // no agent ever ran
      },
    );
  });

  test("Scout runtime timeout → CrashEntry with phase: scout", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([timeout("scout")]);
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("crash");
      if (result.status === "crash") {
        expect(result.phase).toBe("scout");
        expect(result.crashReason).toBe("timed_out");
        expect(result.error).toContain("timed out");
      }
    });
  });

  test("Worker schema-fail → CrashEntry with phase: worker; reset to checkpoint", async () => {
    await withCycleRepo({}, async (cwd) => {
      // The handler matches on every Worker call, so both `runAgent`'s
      // first attempt and its one-shot retry receive the same malformed
      // output — that's the path that produces `kind: "schema-failed"`.
      // We also have the Worker create a real commit before returning bad
      // output so the test asserts the checkpoint reset actually fires.
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            // Side-effect on first call: simulate the Worker committing.
            const head = spawnSync("git", ["log", "-1", "--pretty=%s"], {
              cwd,
              encoding: "utf8",
            }).stdout;
            if (!head.includes("orphan-feat")) {
              writeFileSync(join(cwd, "feat.ts"), "export const x = 1;\n");
              runSync(cwd, "git", ["add", "feat.ts"]);
              runSync(cwd, "git", ["commit", "-q", "-m", "orphan-feat"]);
            }
            return { output: "{ not valid", tokensUsed: 50, durationMs: 25, status: "ok" };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };

      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle(baseDeps(cwd, runtime));
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      expect(result.status).toBe("crash");
      // The Worker's orphan commit must not survive a phase-fail.
      expect(after).toBe(before);
      if (result.status === "crash") {
        expect(result.phase).toBe("worker");
        expect(result.crashReason).toBe("schema_invalid");
        expect(result.error).toContain("schema validation");
        expect(result.error).toContain("not valid"); // raw-output excerpt
      }
    });
  });

  test("Worker token-budget overrun → reset to checkpoint", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            writeFileSync(join(cwd, "feat.ts"), "x;\n");
            runSync(cwd, "git", ["add", "feat.ts"]);
            runSync(cwd, "git", ["commit", "-q", "-m", "orphan"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 50_000,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };
      const deps = baseDeps(cwd, runtime, {
        safety: {
          maxCyclesWithoutProgress: 5,
          maxTokensPerCycle: 10_000,
          maxTotalTokens: 100_000,
        },
      });
      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle(deps);
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      expect(result.status).toBe("crash");
      expect(after).toBe(before); // orphan Worker commit must be gone
      if (result.status === "crash") {
        expect(result.phase).toBe("worker");
        expect(result.crashReason).toBe("token_budget_exhausted");
        expect(result.error).toContain("token budget");
      }
    });
  });

  test("Gatekeeper crash resets to checkpoint", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            writeFileSync(join(cwd, "feat.ts"), "export const x = 1;\n");
            runSync(cwd, "git", ["add", "feat.ts"]);
            runSync(cwd, "git", ["commit", "-q", "-m", "feat: add x"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "gatekeeper") {
            return { output: "", tokensUsed: 0, durationMs: 100, status: "timeout" };
          }
          throw new Error("unexpected");
        },
      };

      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle(baseDeps(cwd, runtime));
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      expect(result.status).toBe("crash");
      expect(after).toBe(before);
      if (result.status === "crash") {
        expect(result.phase).toBe("gatekeeper");
        expect(result.crashReason).toBe("timed_out");
      }
    });
  });

  test("Scout runtime status:stalled → crashReason: stalled", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          return { output: "", tokensUsed: 0, durationMs: 25, status: "stalled" };
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("crash");
      if (result.status === "crash") {
        expect(result.phase).toBe("scout");
        expect(result.crashReason).toBe("stalled");
        expect(result.error).toContain("stalled");
        expect(result.learnings).toContain("Scout phase stalled");
      }
    });
  });

  test("Scout runtime status:error → crashReason: runtime_error", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          return { output: "boom", tokensUsed: 0, durationMs: 25, status: "error" };
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("crash");
      if (result.status === "crash") {
        expect(result.phase).toBe("scout");
        expect(result.crashReason).toBe("runtime_error");
        expect(result.error).toContain("agent runtime error");
      }
    });
  });

  test("Catch-all: runtime that throws unexpectedly → crashReason: runtime_error", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          throw new Error("unexpected runtime explosion");
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("crash");
      if (result.status === "crash") {
        // First runtime call is Scout; the throw propagates through runAgent
        // and lands in runCycle's outer catch.
        expect(result.phase).toBe("scout");
        expect(result.crashReason).toBe("runtime_error");
        expect(result.error).toContain("unexpected runtime explosion");
      }
    });
  });
});

describe("runCycle — token budget", () => {
  test("token cap exceeded after Scout phase → crash with phase: scout", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([
        // Scout returns a valid task BUT spends too many tokens.
        {
          match: (o) => rolePromptForTool(o) === "scout",
          result: {
            output: JSON.stringify(validScout()),
            tokensUsed: 50_000,
            durationMs: 50,
            status: "ok",
          },
        },
      ]);
      const deps = baseDeps(cwd, runtime, {
        safety: {
          maxCyclesWithoutProgress: 5,
          maxTokensPerCycle: 10_000,
          maxTotalTokens: 100_000,
        },
      });
      const result = await runCycle(deps);
      expect(result.status).toBe("crash");
      if (result.status === "crash") {
        expect(result.phase).toBe("scout");
        expect(result.crashReason).toBe("token_budget_exhausted");
        expect(result.error).toContain("token budget");
      }
    });
  });
});

describe("runCycle — multi-cycle integration", () => {
  test("runs three cycles, accumulating history; cycle numbers monotonic; Scout sees prior learnings via preamble", async () => {
    // This is the closest thing to a real-world e2e test we can do without a
    // model: alternate keep/discard/idle across three cycles, assert each
    // Scout's system prompt contains the prior cycle's learnings.
    await withCycleRepo({}, async (cwd) => {
      const scoutSystemPrompts: string[] = [];
      let workerSeq = 0;

      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            scoutSystemPrompts.push(opts.systemPrompt);
            // Cycle 3: idle. Cycles 1,2: produce a task.
            if (scoutSystemPrompts.length === 3) {
              return {
                output: JSON.stringify({
                  kind: "idle",
                  learnings: "all known wins exhausted; idle.",
                }),
                tokensUsed: 100,
                durationMs: 50,
                status: "ok",
              };
            }
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            workerSeq++;
            const file = `feat${workerSeq}.ts`;
            writeFileSync(join(cwd, file), `export const x${workerSeq} = ${workerSeq};\n`);
            runSync(cwd, "git", ["add", file]);
            runSync(cwd, "git", ["commit", "-q", "-m", `feat ${workerSeq}`]);
            return {
              output: JSON.stringify({
                commitHash: "<set-by-orchestrator>",
                notes: `worker ${workerSeq}`,
              }),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "gatekeeper") {
            // Cycle 1 keeps; cycle 2 discards.
            const isKeep = workerSeq === 1;
            return {
              output: JSON.stringify(
                isKeep
                  ? {
                      status: "keep",
                      reason: "criterion met",
                      simplification: false,
                      learnings: "worker-1-lesson",
                    }
                  : {
                      status: "discard",
                      reason: "criterion failed",
                      simplification: false,
                      learnings: "worker-2-lesson",
                    },
              ),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };

      // Cycle 1.
      const e1 = await runCycle({ ...baseDeps(cwd, runtime), cycleNumber: 1, history: [] });
      expect(e1.status).toBe("keep");

      // Cycle 2 — feed cycle 1 into history.
      const e2 = await runCycle({
        ...baseDeps(cwd, runtime),
        cycleNumber: 2,
        history: [e1],
      });
      expect(e2.status).toBe("discard");

      // Cycle 3 — feed both prior into history; Scout idles.
      const e3 = await runCycle({
        ...baseDeps(cwd, runtime),
        cycleNumber: 3,
        history: [e1, e2],
      });
      expect(e3.status).toBe("idle");

      // Cycle numbers are monotonic.
      expect([e1.cycle, e2.cycle, e3.cycle]).toEqual([1, 2, 3]);

      // The third Scout's system prompt summarized the first two cycles'
      // learnings — proves the preamble + summarizeHistory pipeline carries
      // signal through the cycle boundary.
      expect(scoutSystemPrompts).toHaveLength(3);
      const scout3 = scoutSystemPrompts[2] ?? "";
      expect(scout3).toContain("Current cycle: 3");
      expect(scout3).toContain("worker-1-lesson");
      expect(scout3).toContain("worker-2-lesson");
    });
  });
});

describe("runCycle — empty Worker diff (spec §1)", () => {
  test("Worker commits with --allow-empty; Gatekeeper sees empty diffStats; keep is honored", async () => {
    // Per spec §1: "If the Worker determines the task is already satisfied or
    // produces no meaningful changes, it must still create a commit." This
    // test confirms the cycle loop survives an empty-diff keep cycle without
    // crashing on the diff classifier or persisting a malformed entry.
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            // No file edits — just an empty commit.
            runSync(cwd, "git", [
              "commit",
              "--allow-empty",
              "-q",
              "-m",
              "empty: already satisfied",
            ]);
            return {
              output: JSON.stringify({
                commitHash: "ignored",
                notes: "task was already satisfied; emitted empty commit.",
              }),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "gatekeeper") {
            return {
              output: JSON.stringify(validKeepGate),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error("unexpected");
        },
      };

      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("keep");
      if (result.status === "keep") {
        // DiffStats are zeroed across the board for an empty commit.
        expect(result.diffStats.codeFilesChanged).toEqual([]);
        expect(result.diffStats.testFilesChanged).toEqual([]);
        expect(result.diffStats.codeLinesAdded).toBe(0);
        expect(result.diffStats.codeLinesRemoved).toBe(0);
        expect(result.diffStats.assertionsAdded).toBe(0);
      }
    });
  });
});

describe("runCycle — failing scalar metric", () => {
  test("a configured metric whose command fails records null without crashing the cycle", async () => {
    await withCycleRepo({}, async (cwd) => {
      // Metric script that exits non-zero — runMetrics returns null.
      writeFileSync(join(cwd, "bad-metric.sh"), "#!/bin/sh\nexit 1\n");
      runSync(cwd, "chmod", ["+x", "bad-metric.sh"]);

      const config: Partial<Config> = {
        metrics: {
          lint: { command: "sh bad-metric.sh", direction: "lower" },
        },
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const result = await runCycle(baseDeps(cwd, runtime, config));
      expect(result.status).toBe("idle");
      // Idle skips post-work; baseline metrics-runner ran and returned null.
      // The cycle didn't crash — that's the assertion.
    });
  });
});

describe("runCycle — diff classification + integration", () => {
  test("captures non-empty DiffStats when the Worker actually edits files", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = rolePromptForTool(opts);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            writeFileSync(join(cwd, "feat.ts"), "export const x = 1;\nexport const y = 2;\n");
            runSync(cwd, "git", ["add", "feat.ts"]);
            runSync(cwd, "git", ["commit", "-q", "-m", "feat"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "gatekeeper") {
            return {
              output: JSON.stringify(validKeepGate),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error("unexpected");
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("keep");
      if (result.status === "keep") {
        expect(result.diffStats.codeFilesChanged).toEqual(["feat.ts"]);
        expect(result.diffStats.codeLinesAdded).toBe(2);
      }
    });
  });
});
