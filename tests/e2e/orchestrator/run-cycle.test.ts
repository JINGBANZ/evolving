import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import type { AgentRole } from "../../../src/agent-runtime/types.js";
import { getCurrentCommitHash } from "../../../src/git/checkpoint.js";
import { addWorktree } from "../../../src/git/worktree.js";
import type { CarriedBaseline } from "../../../src/orchestrator/carried-baseline.js";
import { runCycle } from "../../../src/orchestrator/run-cycle.js";
import type {
  SandboxedSpawnOpts,
  SandboxedSpawnResult,
  SandboxManager,
} from "../../../src/sandbox/manager.js";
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
  // Post-ADR 019 the orchestrator threads `role` directly on the run options;
  // adapters no longer receive a tool palette to disambiguate from.
  return opts.role ?? null;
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
    testing: { command: "sh test.sh" },
    runtime: {
      backend: "claude-code",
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
  "pr-writer": "pr-writer role prompt",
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
    runSync(cwd, "git", ["init", "--template=", "-q", "-b", "main"]);
    // Initial commit so HEAD has a hash.
    writeFileSync(join(cwd, "README.md"), "seed");
    runSync(cwd, "git", ["add", "README.md"]);
    runSync(cwd, "git", ["commit", "-q", "-m", "seed"]);

    // The sandbox profile bind-mounts `<userGit>/worktrees/<runId>/{HEAD,…}`
    // and `<userGit>/refs/heads/evolving/<runId>` as RW carve-outs out of an
    // otherwise read-only `.git`. In production those paths are created by
    // `git worktree add`; here cwd is a plain `git init` repo, so we
    // pre-create the skeleton bwrap binds into. Cover the cycle numbers
    // all tests use (1 single-cycle, 1–3 multi-cycle).
    //
    // The `gitdir` and `commondir` pointer files MUST be non-empty.
    // Linux git's housekeeping (auto-triggered between cycles via the
    // orchestrator's `git rev-parse` and `git diff` calls) treats a
    // worktree with empty pointer files as broken and prunes the whole
    // `<runId>/` directory. After the prune, bwrap's setup for the next
    // sandbox spawn hits `Can't mkdir … .git/worktrees: Read-only file
    // system` and the cycle crashes at the baseline phase. macOS git
    // does not prune as aggressively, which is why this only manifested
    // on the Linux CI runner.
    //
    // We write byte content that resembles what `git worktree add`
    // produces. The `gitdir` target does not have to exist on disk —
    // current Linux git only checks that the pointer is non-empty
    // before granting the worktree a stay of execution. If a future
    // git release starts validating the target's existence, we'll need
    // to materialize a `worktree-cycle-N/` directory too.
    for (const n of [1, 2, 3]) {
      const wt = join(cwd, ".git", "worktrees", `cycle-${n}`);
      mkdirSync(wt, { recursive: true });
      // Non-empty pointer files keep git's prune sweep at bay.
      // `commondir = ../..` resolves from `<cwd>/.git/worktrees/cycle-N/`
      // to `<cwd>/.git/`.
      writeFileSync(join(wt, "gitdir"), `${join(cwd, `worktree-cycle-${n}`, ".git")}\n`);
      writeFileSync(join(wt, "commondir"), "../..\n");
      writeFileSync(join(wt, "config.worktree"), "");
      writeFileSync(join(wt, "HEAD"), "ref: refs/heads/main\n");
      // The remaining files only need to exist as bind targets; bwrap
      // doesn't care about contents and the sandboxed test command
      // never reads them.
      for (const f of [
        "index",
        "ORIG_HEAD",
        "FETCH_HEAD",
        "MERGE_HEAD",
        "MERGE_MSG",
        "COMMIT_EDITMSG",
      ]) {
        writeFileSync(join(wt, f), "");
      }
      mkdirSync(join(wt, "logs"), { recursive: true });
    }
    mkdirSync(join(cwd, ".git", "refs", "heads", "evolving"), { recursive: true });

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

const logPath = "/tmp/x.jsonl";

function baseDeps(cwd: string, runtime: AgentRuntime, overrides: Partial<Config> = {}) {
  return {
    cwd,
    config: makeConfig(overrides),
    cycleNumber: 1,
    history: [] as CycleEntry[],
    runtime,
    rolePrompts,
    logPath,
  };
}

// -------------------------------------------------------------------- //
// Tests                                                                 //
// -------------------------------------------------------------------- //

// Skip describes that drive `runCycle` against a REAL sandbox (i.e.
// no `sandbox: ...` injected — runCycle synthesizes one via
// `buildCycleSandbox(deps)`). When this test process is itself
// confined by an outer sandbox, the inner `sandbox-exec` invocation
// can't nest — those tests fail at every spawn. ASRT sets
// `SANDBOX_RUNTIME=1` on every confined process; we use that as the
// canonical "am I nested?" signal. The two Task 27 describes below
// inject a `scriptedSandbox` and do NOT need this skip.
const SKIP_UNDER_OUTER_SANDBOX = process.env.SANDBOX_RUNTIME === "1";

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — happy path", () => {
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

  test("onActivity tags forwarded events with the agent phase currently in flight", async () => {
    // Build a fake runtime that fires one activity event per call, so we can
    // observe how `runCycle` tags each event with its source role. The fake
    // also asserts that the per-call `onActivity` callback `runCycle` threads
    // through is wired up at all — otherwise `seen` stays empty and the
    // assertion fires.
    const calls: AgentRunOptions[] = [];
    const runtime: AgentRuntime = {
      async run(opts: AgentRunOptions) {
        calls.push(opts);
        const role = opts.role;
        opts.onActivity?.({ kind: "tool-use", tool: "Bash", input: { command: `from-${role}` } });
        let output: object;
        if (role === "scout") output = validScout();
        else if (role === "worker") output = validWorker;
        else if (role === "gatekeeper") output = validKeepGate;
        else throw new Error(`unexpected role: ${role}`);
        return { output: JSON.stringify(output), tokensUsed: 50, durationMs: 1, status: "ok" };
      },
    };
    const seen: Array<{ phase: string; command: string }> = [];
    await withCycleRepo({}, async (cwd) => {
      await runCycle({
        ...baseDeps(cwd, runtime),
        onActivity: (phase, event) => {
          if (event.kind !== "tool-use") return;
          const command = typeof event.input.command === "string" ? event.input.command : "";
          seen.push({ phase, command });
        },
      });
    });
    expect(seen).toEqual([
      { phase: "scout", command: "from-scout" },
      { phase: "worker", command: "from-worker" },
      { phase: "gatekeeper", command: "from-gatekeeper" },
    ]);
  });

  test("onActivity is omitted from the runtime call when the caller did not supply one", async () => {
    // Coverage for the `undefined` arm of the activity plumbing in
    // `baseRunDeps`: when the caller leaves `onActivity` unset, the
    // `RunAgentBase` it produces must also leave `onActivity` undefined so
    // adapters can treat the field as a pure optional rather than always-
    // present-but-no-op.
    const { runtime, calls } = fakeRuntime([
      ok("scout", validScout()),
      ok("worker", validWorker, 200),
      ok("gatekeeper", validKeepGate, 80),
    ]);
    await withCycleRepo({}, async (cwd) => {
      await runCycle(baseDeps(cwd, runtime));
    });
    for (const c of calls) expect(c.onActivity).toBeUndefined();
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
        expect(result.code).toBe("rejected");
        expect(result.diffStats?.codeFilesChanged).toContain("feat.ts");
      }
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — climb-toward-green Scout constraint", () => {
  test("red baseline (non-zero exit, suite ran) injects the climb HARD CONSTRAINT into Scout input", async () => {
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "5 pass"
exit 1
`,
      },
      async (cwd) => {
        const { runtime, calls } = fakeRuntime([ok("scout", idleScout)]);
        const deps = baseDeps(cwd, runtime, {
          testing: { command: "sh test.sh" },
        });
        await runCycle(deps);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.input).toContain("HARD CONSTRAINT");
        expect(calls[0]?.input).toContain("exits non-zero");
      },
    );
  });

  test("green baseline does not inject the constraint", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime, calls } = fakeRuntime([ok("scout", idleScout)]);
      await runCycle(baseDeps(cwd, runtime));
      expect(calls[0]?.input).not.toContain("HARD CONSTRAINT");
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — regression gate (ADR 030)", () => {
  // Scout (valid task) → Worker (writes + commits feat.ts) → Gatekeeper keep.
  // The committed file lets the testScript report a different verdict at
  // post-work than at baseline, so we can drive a baseline-relative change
  // and assert the deterministic gate overrides the Gatekeeper's keep.
  function keepRuntimeThatCommits(cwd: string): AgentRuntime {
    return {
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
          return {
            output: JSON.stringify(validKeepGate),
            tokensUsed: 80,
            durationMs: 50,
            status: "ok",
          };
        }
        throw new Error(`unexpected role ${role}`);
      },
    };
  }

  test("green baseline → post-work exits non-zero: keep overridden to discard", async () => {
    // Baseline is clean (no feat.ts → exit 0). The Worker commits feat.ts;
    // post-work then exits 1 with zero failing tests (a coverage-style trip).
    // The Gatekeeper says keep, but the green→red transition is a regression.
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "5 pass"
echo "0 fail"
[ -f feat.ts ] && exit 1
exit 0
`,
      },
      async (cwd) => {
        const before = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd,
          encoding: "utf8",
        }).stdout.trim();
        const result = await runCycle(
          baseDeps(cwd, keepRuntimeThatCommits(cwd), {
            testing: { command: "sh test.sh" },
          }),
        );
        const after = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd,
          encoding: "utf8",
        }).stdout.trim();
        expect(result.status).toBe("discard");
        expect(after).toBe(before); // reset to checkpoint
        if (result.status === "discard") expect(result.reason).toContain("exits non-zero");
      },
    );
  });

  test("red baseline → more failing tests post-work: keep overridden to discard", async () => {
    // Baseline already red (1 fail, exit 1) but ran → climb mode. The Worker's
    // change pushes failures to 3 — a clear test-failure regression while
    // climbing, so the keep is overridden.
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "3 pass"
if [ -f feat.ts ]; then echo "3 fail"; else echo "1 fail"; fi
exit 1
`,
      },
      async (cwd) => {
        const result = await runCycle(
          baseDeps(cwd, keepRuntimeThatCommits(cwd), {
            testing: { command: "sh test.sh" },
          }),
        );
        expect(result.status).toBe("discard");
        if (result.status === "discard") {
          expect(result.reason).toContain("failing tests increased from 1 to 3");
        }
      },
    );
  });

  test("red baseline → non-worsening post-work: climb progress is kept", async () => {
    // Baseline red (1 fail) but ran. The Worker raises passes without adding
    // failures (still 1 fail, exit 1) — progress toward green, not a
    // regression — so the Gatekeeper keep stands.
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
if [ -f feat.ts ]; then echo "5 pass"; else echo "3 pass"; fi
echo "1 fail"
exit 1
`,
      },
      async (cwd) => {
        const before = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd,
          encoding: "utf8",
        }).stdout.trim();
        const result = await runCycle(
          baseDeps(cwd, keepRuntimeThatCommits(cwd), {
            testing: { command: "sh test.sh" },
          }),
        );
        const after = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd,
          encoding: "utf8",
        }).stdout.trim();
        expect(result.status).toBe("keep");
        expect(after).not.toBe(before); // the Worker's commit was kept
      },
    );
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — crash paths", () => {
  test("baseline test failure → failure-origin discard with phase: baseline", async () => {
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
        expect(result.status).toBe("discard");
        if (result.status === "discard") {
          expect(result.phase).toBe("baseline");
          expect(result.code).toBe("runtime_error");
          expect(result.reason).toContain("test runner exploded");
          expect(result.learnings).toContain("test setup is broken");
        }
        expect(calls).toHaveLength(0); // no agent ever ran
      },
    );
  });

  test("Scout runtime timeout → failure-origin discard with phase: scout", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([timeout("scout")]);
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("scout");
        expect(result.code).toBe("timed_out");
        expect(result.reason).toContain("timed out");
      }
    });
  });

  test("Worker schema-fail → failure-origin discard with phase: worker; reset to checkpoint", async () => {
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

      expect(result.status).toBe("discard");
      // The Worker's orphan commit must not survive a phase-fail.
      expect(after).toBe(before);
      if (result.status === "discard") {
        expect(result.phase).toBe("worker");
        expect(result.code).toBe("schema_invalid");
        expect(result.reason).toContain("schema validation");
        expect(result.reason).toContain("not valid"); // raw-output excerpt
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

      expect(result.status).toBe("discard");
      expect(after).toBe(before); // orphan Worker commit must be gone
      if (result.status === "discard") {
        expect(result.phase).toBe("worker");
        expect(result.code).toBe("token_budget_exhausted");
        expect(result.reason).toContain("token budget");
      }
    });
  });

  test("pre-Worker dirty paths are exempted; only Worker-introduced dirt crashes the cycle", async () => {
    await withCycleRepo({}, async (cwd) => {
      // Plant an untracked file before runCycle starts. This represents
      // user scratch / fixture artifact / residue from a crashed prior
      // cycle. The Worker doesn't touch it; the assertion must not blame
      // the Worker for it.
      writeFileSync(join(cwd, "pre-existing-scratch.txt"), "user notes");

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
            // Well-behaved Worker: writes a tracked file and commits it
            // via path-scoped `git add`. Leaves the pre-existing scratch
            // alone.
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
              output: JSON.stringify(validKeepGate),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };

      const result = await runCycle(baseDeps(cwd, runtime));

      // The pre-existing scratch is still there post-Worker, but it was
      // also there pre-Worker — the assertion exempts it, so the cycle
      // proceeds through tests and Gatekeeper to a clean keep.
      expect(result.status).toBe("keep");
      expect(existsSync(join(cwd, "pre-existing-scratch.txt"))).toBe(true);
    });
  });

  test("Worker under-stages new file → failure-origin discard with reset; worktree-clean assertion fires", async () => {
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
            // Reproduce the under-staging bug: the Worker writes a tracked
            // modification + a new file, then `git commit -am` stages only
            // the modification. `new.ts` is left untracked on disk.
            writeFileSync(join(cwd, "README.md"), "modified by worker\n");
            writeFileSync(join(cwd, "new.ts"), "export const x = 1;\n");
            runSync(cwd, "git", ["commit", "-qam", "under-staged"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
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
      // The Worker's partial commit must not survive — keep semantics
      // require a clean Gatekeeper verdict, which we never reached.
      expect(after).toBe(before);
      if (result.status === "discard") {
        expect(result.phase).toBe("worker");
        expect(result.code).toBe("runtime_error");
        expect(result.reason).toContain("Worker commit incomplete");
        expect(result.reason).toContain("new.ts");
      }
    });
  });

  test("Gatekeeper failure (discard) resets to checkpoint", async () => {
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

      expect(result.status).toBe("discard");
      expect(after).toBe(before);
      if (result.status === "discard") {
        expect(result.phase).toBe("gatekeeper");
        expect(result.code).toBe("timed_out");
      }
    });
  });

  test("Scout runtime status:stalled → code: stalled", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          return { output: "", tokensUsed: 0, durationMs: 25, status: "stalled" };
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("scout");
        expect(result.code).toBe("stalled");
        expect(result.reason).toContain("stalled");
        expect(result.learnings).toContain("Scout phase stalled");
      }
    });
  });

  test("Scout runtime status:error → code: runtime_error", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          return { output: "boom", tokensUsed: 0, durationMs: 25, status: "error" };
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("scout");
        expect(result.code).toBe("runtime_error");
        expect(result.reason).toContain("agent runtime error");
      }
    });
  });

  test("Catch-all: runtime that throws unexpectedly → code: runtime_error", async () => {
    await withCycleRepo({}, async (cwd) => {
      const runtime: AgentRuntime = {
        async run() {
          throw new Error("unexpected runtime explosion");
        },
      };
      const result = await runCycle(baseDeps(cwd, runtime));
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        // First runtime call is Scout; the throw propagates through runAgent
        // and lands in runCycle's outer catch.
        expect(result.phase).toBe("scout");
        expect(result.code).toBe("runtime_error");
        expect(result.reason).toContain("unexpected runtime explosion");
      }
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — token budget", () => {
  test("token cap exceeded after Scout phase → failure-origin discard with phase: scout", async () => {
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
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("scout");
        expect(result.code).toBe("token_budget_exhausted");
        expect(result.reason).toContain("token budget");
      }
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — multi-cycle integration", () => {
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

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — empty Worker diff (spec §1)", () => {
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

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — failing scalar metric", () => {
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

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — diff classification + integration", () => {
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

// -------------------------------------------------------------------- //
// Preflight + setup phases (Task 27)                                    //
// -------------------------------------------------------------------- //

/**
 * Spin up a real evolving worktree under a host repo. The host repo gets a
 * single seed commit on `main`; `addWorktree` then creates the per-run
 * worktree at `.evolving/worktrees/<runId>/` checked out on
 * `evolving/<runId>`. Returns both paths for the test to drive.
 */
async function withWorktreeSetup(
  runId: string,
  fn: (paths: {
    repoRoot: string;
    worktreeRoot: string;
    /**
     * Production-shaped per-run state dir (`<repoRoot>/.evolving/runs/<runId>/`).
     * Pre-created so tests can place install stamps and other per-run artifacts
     * here without needing their own mkdir step.
     */
    runDir: string;
  }) => Promise<void>,
): Promise<void> {
  const repoRoot = mkdtempSync(join(tmpdir(), "evolving-wt-"));
  assertInsideTmpdir(repoRoot);
  try {
    runSync(repoRoot, "git", ["init", "--template=", "-q", "-b", "main"]);
    writeFileSync(join(repoRoot, "README.md"), "seed");
    // A realistic project gitignores its install dir, so the cycle's preflight
    // clean (which honors .gitignore) leaves `node_modules/` intact across
    // cycles — matching production, where deps survive between cycles.
    writeFileSync(join(repoRoot, ".gitignore"), "node_modules/\n");
    runSync(repoRoot, "git", ["add", "README.md", ".gitignore"]);
    runSync(repoRoot, "git", ["commit", "-q", "-m", "seed"]);
    const { worktreeRoot } = await addWorktree({ repoRoot, runId, baseBranch: "main" });
    // The seed file lives in the worktree too — write a passing test script.
    writeFileSync(
      join(worktreeRoot, "test.sh"),
      `#!/bin/sh
echo "5 pass"
echo "0 fail"
echo "All files | 95 |"
exit 0
`,
    );
    runSync(worktreeRoot, "chmod", ["+x", "test.sh"]);
    const runDir = join(repoRoot, ".evolving", "runs", runId);
    mkdirSync(runDir, { recursive: true });
    await fn({ repoRoot, worktreeRoot, runDir });
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

/**
 * A scripted {@link SandboxManager}. Each spawned command is matched
 * against a sequence of handlers; the first match wins. Records every
 * spawn for inspection.
 */
function scriptedSandbox(
  handlers: {
    match: (opts: SandboxedSpawnOpts) => boolean;
    result: SandboxedSpawnResult;
  }[],
): { sandbox: SandboxManager; spawns: SandboxedSpawnOpts[] } {
  const spawns: SandboxedSpawnOpts[] = [];
  const violations = { violations: [] } as unknown as SandboxedSpawnResult["violations"];
  const sandbox: SandboxManager = {
    async spawn(opts) {
      spawns.push(opts);
      const h = handlers.find((x) => x.match(opts));
      if (!h) throw new Error(`scripted sandbox: no match for ${opts.command}`);
      return h.result;
    },
    violations: () => violations,
  };
  return { sandbox, spawns };
}

const passingTestSpawn: SandboxedSpawnResult = {
  stdout: "5 pass\n0 fail\nAll files | 95 |\n",
  stderr: "",
  exitCode: 0,
  violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
  timedOut: false,
  aborted: false,
};

describe("runCycle — preflight phase (Task 27)", () => {
  test("planted HEAD file at worktree root → phase: preflight, no Scout invocation", async () => {
    await withWorktreeSetup("plant1", async ({ worktreeRoot }) => {
      // Plant a fake bare-repo HEAD file at the worktree root before runCycle.
      writeFileSync(join(worktreeRoot, "HEAD"), "ref: refs/heads/main\n");

      const calls: AgentRunOptions[] = [];
      const runtime: AgentRuntime = {
        async run(opts) {
          calls.push(opts);
          throw new Error("Scout should not be invoked when preflight rejects");
        },
      };

      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "plant1",
        worktreeRoot,
      });

      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("preflight");
        expect(result.reason).toContain("bare-repo plant detected");
        expect(result.learnings).toContain("preflight rejected the worktree state");
      }
      expect(calls).toHaveLength(0);
    });
  });

  test("out-of-tree top-level symlink → phase: preflight", async () => {
    await withWorktreeSetup("plant2", async ({ worktreeRoot }) => {
      // A symlink at the top of the worktree pointing outside it is the
      // second class of plant scrubBareRepoPlants rejects.
      const outside = mkdtempSync(join(tmpdir(), "evolving-outside-"));
      assertInsideTmpdir(outside);
      try {
        symlinkSync(outside, join(worktreeRoot, "escape"));
        const runtime: AgentRuntime = {
          async run() {
            throw new Error("Scout should not be invoked");
          },
        };
        const result = await runCycle({
          ...baseDeps(worktreeRoot, runtime),
          runId: "plant2",
          worktreeRoot,
        });
        expect(result.status).toBe("discard");
        if (result.status === "discard") {
          expect(result.phase).toBe("preflight");
          expect(result.reason).toContain("symlink");
        }
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  test("clean worktree → preflight passes; cycle proceeds to Scout", async () => {
    await withWorktreeSetup("clean1", async ({ worktreeRoot }) => {
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "clean1",
        worktreeRoot,
        sandbox,
      });
      expect(result.status).toBe("idle");
    });
  });

  test("plant detected mid-cycle (S-R3-3): scrub before orchestrator-side git diff catches Worker plant", async () => {
    await withWorktreeSetup("midplant", async ({ worktreeRoot }) => {
      // The Worker handler plants a HEAD file during its phase, simulating
      // an agent that wrote a malicious file. The scrub before the diff
      // classifier's git invocation must catch it before git reinterprets
      // the worktree.
      const runtime: AgentRuntime = {
        async run(opts) {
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
            // Plant *during* the Worker phase — runCycle's pre-diff scrub
            // should reject this before the diff classifier runs.
            writeFileSync(join(worktreeRoot, "objects"), "evil");
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "midplant",
        worktreeRoot,
        sandbox,
      });
      expect(result.status).toBe("discard");
      // The post-Worker worktree-clean assertion does `git status`, which
      // is itself an orchestrator-side git invocation — so it gets a scrub
      // immediately before. That scrub catches the Worker's plant within
      // the worker phase (one phase earlier than the diff-classifier scrub
      // used to catch it; the security property is identical, the phase
      // attribution shifts to whoever did the planting).
      if (result.status === "discard") {
        expect(result.phase).toBe("worker");
        expect(result.reason).toContain("bare-repo plant detected");
      }
    });
  });

  test("preflight reset+clean wipes a pre-existing orphan before the cycle proceeds (ADR 028)", async () => {
    await withWorktreeSetup("orphan-clean", async ({ worktreeRoot }) => {
      // An orphan: an untracked file an earlier crashed cycle left behind
      // (`git reset --hard` keeps untracked files). Left in place it would
      // fool the next Scout into treating it as an existing file and could be
      // imported by a kept commit. The preflight clean wipes it at cycle start.
      writeFileSync(join(worktreeRoot, "orphan-helper.ts"), "export const x = 1;\n");
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "orphan-clean",
        worktreeRoot,
        sandbox,
      });
      expect(result.status).toBe("idle");
      expect(existsSync(join(worktreeRoot, "orphan-helper.ts"))).toBe(false);
    });
  });

  test("Worker under-stages a new file in the managed worktree → failure-origin discard with reset", async () => {
    await withWorktreeSetup("understage-wt", async ({ worktreeRoot }) => {
      const runtime: AgentRuntime = {
        async run(opts) {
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
            // `git commit -am` stages the tracked mod but drops the new file.
            // The preflight clean left a pristine tree, so `new.ts` is *new*
            // dirt — caught by the post-commit assertion.
            writeFileSync(join(worktreeRoot, "README.md"), "modified by worker\n");
            writeFileSync(join(worktreeRoot, "new.ts"), "export const x = 1;\n");
            runSync(worktreeRoot, "git", ["commit", "-qam", "under-staged"]);
            return {
              output: JSON.stringify(validWorker),
              tokensUsed: 200,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "understage-wt",
        worktreeRoot,
        sandbox,
      });
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: worktreeRoot,
        encoding: "utf8",
      }).stdout.trim();

      expect(result.status).toBe("discard");
      expect(after).toBe(before); // partial commit reset away
      if (result.status === "discard") {
        expect(result.phase).toBe("worker");
        expect(result.reason).toContain("Worker commit incomplete");
        expect(result.reason).toContain("new.ts");
      }
    });
  });
});

describe("runCycle — setup phase (Task 27)", () => {
  test("setup runs when installedSentinel is missing", async () => {
    await withWorktreeSetup("setup1", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      writeFileSync(join(worktreeRoot, "package.json"), '{"name":"x"}');
      // package.json is a tracked project file (so it survives the preflight
      // clean, like in a real repo).
      runSync(worktreeRoot, "git", ["add", "package.json"]);
      runSync(worktreeRoot, "git", ["commit", "-q", "-m", "add package.json"]);
      // Sentinel `node_modules` does NOT exist → setup must run.
      const setupCommands: string[] = [];
      const { sandbox, spawns } = scriptedSandbox([
        {
          match: (o) => o.command.includes("npm install"),
          result: {
            stdout: "ok",
            stderr: "",
            exitCode: 0,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: false,
          },
        },
        { match: () => true, result: passingTestSpawn },
      ]);
      // After "install", create the sentinel so the post-test scrub doesn't
      // re-trigger; also create node_modules to stop further re-install.
      const wrappedSandbox: SandboxManager = {
        ...sandbox,
        async spawn(opts) {
          if (opts.command.includes("npm install")) {
            setupCommands.push(opts.command);
            mkdirSync(join(worktreeRoot, "node_modules"));
          }
          return sandbox.spawn(opts);
        },
        violations: sandbox.violations,
      };

      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const config: Partial<Config> = {
        setup: {
          command: "npm install",
          markerFile: "package.json",
          installedSentinel: "node_modules",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup1",
        worktreeRoot,
        sandbox: wrappedSandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("idle");
      expect(setupCommands).toEqual(["npm install"]);
      // Stamp file should now exist with the marker file's hash.
      expect(existsSync(stamp)).toBe(true);
      expect(readFileSync(stamp, "utf8")).toMatch(/^[a-f0-9]{64}$/);
      // The sandbox saw at least the install + the test command.
      expect(spawns.length).toBeGreaterThanOrEqual(2);
    });
  });

  test("setup runs when markerFile hash differs from stored stamp", async () => {
    await withWorktreeSetup("setup2", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      // Sentinel is present, but the stored stamp doesn't match the
      // current marker contents — setup must re-run.
      mkdirSync(join(worktreeRoot, "node_modules"));
      writeFileSync(join(worktreeRoot, "package.json"), '{"name":"x","version":"2"}');
      runSync(worktreeRoot, "git", ["add", "package.json"]);
      runSync(worktreeRoot, "git", ["commit", "-q", "-m", "add package.json"]);
      writeFileSync(stamp, "deadbeef".repeat(8));

      let setupRan = 0;
      const { sandbox } = scriptedSandbox([
        {
          match: (o) => o.command === "bun install",
          result: {
            stdout: "",
            stderr: "",
            exitCode: 0,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: false,
          },
        },
        { match: () => true, result: passingTestSpawn },
      ]);
      const wrappedSandbox: SandboxManager = {
        ...sandbox,
        async spawn(opts) {
          if (opts.command === "bun install") setupRan++;
          return sandbox.spawn(opts);
        },
        violations: sandbox.violations,
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const config: Partial<Config> = {
        setup: {
          command: "bun install",
          markerFile: "package.json",
          installedSentinel: "node_modules",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup2",
        worktreeRoot,
        sandbox: wrappedSandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("idle");
      expect(setupRan).toBe(1);
      // Stamp now reflects the new marker hash (no longer "deadbeef…").
      expect(readFileSync(stamp, "utf8")).not.toContain("deadbeef");
    });
  });

  test("setup is skipped when marker hash matches stored stamp", async () => {
    await withWorktreeSetup("setup3", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      mkdirSync(join(worktreeRoot, "node_modules"));
      const marker = '{"name":"x"}';
      writeFileSync(join(worktreeRoot, "package.json"), marker);
      runSync(worktreeRoot, "git", ["add", "package.json"]);
      runSync(worktreeRoot, "git", ["commit", "-q", "-m", "add package.json"]);
      // Pre-compute the SHA-256 the orchestrator will compute, so the
      // hashes match and setup is skipped.
      const { createHash } = await import("node:crypto");
      const expected = createHash("sha256").update(marker).digest("hex");
      writeFileSync(stamp, expected);

      let setupRan = 0;
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const wrappedSandbox: SandboxManager = {
        ...sandbox,
        async spawn(opts) {
          if (opts.command === "bun install") setupRan++;
          return sandbox.spawn(opts);
        },
        violations: sandbox.violations,
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const config: Partial<Config> = {
        setup: {
          command: "bun install",
          markerFile: "package.json",
          installedSentinel: "node_modules",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup3",
        worktreeRoot,
        sandbox: wrappedSandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("idle");
      expect(setupRan).toBe(0);
    });
  });

  test("setup failure mid-run → phase: setup failure (discard); next cycle could retry", async () => {
    await withWorktreeSetup("setup4", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      writeFileSync(join(worktreeRoot, "package.json"), '{"name":"x"}');

      const { sandbox } = scriptedSandbox([
        {
          match: (o) => o.command === "bun install",
          result: {
            stdout: "",
            stderr: "package not found",
            exitCode: 127,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: false,
          },
        },
      ]);
      const calls: AgentRunOptions[] = [];
      const runtime: AgentRuntime = {
        async run(opts) {
          calls.push(opts);
          throw new Error("Scout must not run if setup failed");
        },
      };
      const config: Partial<Config> = {
        setup: {
          command: "bun install",
          markerFile: "package.json",
          installedSentinel: "node_modules",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup4",
        worktreeRoot,
        sandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("setup");
        expect(result.reason).toContain("setup failed");
        expect(result.reason).toContain("exit 127");
        expect(result.learnings).toContain("Setup command failed");
      }
      // Stamp must NOT be updated on failure — the next cycle must retry.
      expect(existsSync(stamp)).toBe(false);
      expect(calls).toHaveLength(0);
    });
  });

  test("setup timeout surfaces as setup-phase discard", async () => {
    await withWorktreeSetup("setup5", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      writeFileSync(join(worktreeRoot, "package.json"), '{"name":"x"}');
      const { sandbox } = scriptedSandbox([
        {
          match: (o) => o.command === "slow-install",
          result: {
            stdout: "",
            stderr: "",
            exitCode: null,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: true,
            aborted: false,
          },
        },
      ]);
      const runtime: AgentRuntime = {
        async run() {
          throw new Error("should not run");
        },
      };
      const config: Partial<Config> = {
        setup: {
          command: "slow-install",
          markerFile: "package.json",
          installedSentinel: "node_modules",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup5",
        worktreeRoot,
        sandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("discard");
      if (result.status === "discard") {
        expect(result.phase).toBe("setup");
        expect(result.reason).toContain("timed out");
      }
    });
  });

  test("setup is skipped when config.setup is unset", async () => {
    await withWorktreeSetup("setup6", async ({ worktreeRoot }) => {
      let setupSpawn = 0;
      const { sandbox } = scriptedSandbox([{ match: () => true, result: passingTestSpawn }]);
      const wrappedSandbox: SandboxManager = {
        ...sandbox,
        async spawn(opts) {
          // Anything that isn't the test command (sh test.sh) would be a
          // setup spawn — fail the test if we see one.
          if (!opts.command.includes("test.sh")) setupSpawn++;
          return sandbox.spawn(opts);
        },
        violations: sandbox.violations,
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "setup6",
        worktreeRoot,
        sandbox: wrappedSandbox,
      });
      expect(result.status).toBe("idle");
      expect(setupSpawn).toBe(0);
    });
  });

  test("setup with empty installedSentinel and missing markerFile → re-installs every cycle", async () => {
    await withWorktreeSetup("setup7", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      let setupRan = 0;
      const { sandbox } = scriptedSandbox([
        {
          match: (o) => o.command === "noop-install",
          result: {
            stdout: "",
            stderr: "",
            exitCode: 0,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: false,
          },
        },
        { match: () => true, result: passingTestSpawn },
      ]);
      const wrappedSandbox: SandboxManager = {
        ...sandbox,
        async spawn(opts) {
          if (opts.command === "noop-install") setupRan++;
          return sandbox.spawn(opts);
        },
        violations: sandbox.violations,
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      // Both fields empty: the helper falls through to "always run" path.
      const config: Partial<Config> = {
        setup: {
          command: "noop-install",
          markerFile: "",
          installedSentinel: "",
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "setup7",
        worktreeRoot,
        sandbox: wrappedSandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("idle");
      expect(setupRan).toBe(1);
    });
  });
});

// -------------------------------------------------------------------- //
// M1.2 — caller AbortSignal short-circuits the cycle                    //
// -------------------------------------------------------------------- //
//
// Spec contract: when the orchestrator's `signal` fires, the in-flight
// phase returns `{ kind: "aborted" }`, runCycle skips every remaining
// phase, and the result is an `IdleEntry` whose learnings string names
// the phase that observed the abort. runCycle does NOT call resetToCommit
// on this path — the SIGINT handler (M1.4) owns the hard-abort reset.
describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — abort short-circuit", () => {
  test("pre-aborted signal: no phase runs, returns interrupted idle entry", async () => {
    await withCycleRepo({}, async (cwd) => {
      const calls: string[] = [];
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          calls.push(opts.role ?? "?");
          // Honor the signal explicitly — runAgent's pre-flight guard should
          // also catch it before we get here.
          if (opts.signal?.aborted) {
            return { output: "", tokensUsed: 0, durationMs: 0, status: "aborted" };
          }
          throw new Error("runtime was called despite pre-aborted signal");
        },
      };
      const controller = new AbortController();
      controller.abort();
      const result = await runCycle({ ...baseDeps(cwd, runtime), signal: controller.signal });
      expect(result.status).toBe("idle");
      if (result.status === "idle") {
        expect(result.learnings).toContain("interrupted");
        expect(result.learnings).toContain("scout"); // Scout was the next phase
      }
      // The runtime must not have been called at all — runAgent's pre-flight
      // guard short-circuits before issuing the first runtime.run.
      expect(calls).toHaveLength(0);
    });
  });

  test("Worker abort: Scout runs, Worker aborts, Gatekeeper is NOT called", async () => {
    await withCycleRepo({}, async (cwd) => {
      const controller = new AbortController();
      const calls: string[] = [];
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = opts.role ?? "?";
          calls.push(role);
          if (role === "scout") {
            return {
              output: JSON.stringify(validScout()),
              tokensUsed: 100,
              durationMs: 50,
              status: "ok",
            };
          }
          if (role === "worker") {
            // Caller cancels mid-Worker — fire the abort and report aborted.
            controller.abort();
            return { output: "", tokensUsed: 42, durationMs: 13, status: "aborted" };
          }
          throw new Error(`gatekeeper must not be called when Worker aborted; got role=${role}`);
        },
      };

      const before = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
      const result = await runCycle({ ...baseDeps(cwd, runtime), signal: controller.signal });
      const after = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();

      // Exactly two runtime calls: Scout (ok) + Worker (aborted). Gatekeeper
      // must not run.
      expect(calls).toEqual(["scout", "worker"]);
      expect(result.status).toBe("idle");
      if (result.status === "idle") {
        expect(result.learnings).toContain("interrupted");
        expect(result.learnings).toContain("worker");
        // Worker token accounting flows into the entry.
        expect(result.tokens.scout).toBe(100);
        expect(result.tokens.worker).toBe(42);
        expect(result.tokens.gatekeeper).toBe(0);
      }
      // No reset on the abort path — runCycle leaves HEAD untouched (the
      // SIGINT handler is responsible for resetting if needed).
      expect(after).toBe(before);
    });
  });

  test("Scout abort: no Worker, no Gatekeeper, no commit", async () => {
    await withCycleRepo({}, async (cwd) => {
      const controller = new AbortController();
      const calls: string[] = [];
      const runtime: AgentRuntime = {
        async run(opts: AgentRunOptions) {
          const role = opts.role ?? "?";
          calls.push(role);
          if (role === "scout") {
            controller.abort();
            return { output: "", tokensUsed: 5, durationMs: 7, status: "aborted" };
          }
          throw new Error(`only Scout should run; got role=${role}`);
        },
      };
      const result = await runCycle({ ...baseDeps(cwd, runtime), signal: controller.signal });
      expect(calls).toEqual(["scout"]);
      expect(result.status).toBe("idle");
      if (result.status === "idle") {
        expect(result.learnings).toContain("interrupted");
        expect(result.learnings).toContain("scout");
        expect(result.tokens.scout).toBe(5);
        expect(result.tokens.worker).toBe(0);
        expect(result.tokens.gatekeeper).toBe(0);
      }
    });
  });

  test("setup-phase sandbox abort surfaces as interrupted, not a setup-timeout discard", async () => {
    // Regression: previously, a sandbox.spawn returning `timedOut: true`
    // (pre-aborted external signal or mid-flight chained abort) caused
    // run-cycle to throw "setup command timed out after Nms" and record a
    // `phase: setup` crash for what was actually a user Ctrl+C. The fix
    // splits the spawn result's `aborted` flag from `timedOut` and routes
    // the abort path to `interruptedEntryOf` instead.
    await withWorktreeSetup("abort-setup", async ({ worktreeRoot, runDir }) => {
      const stamp = join(runDir, "last-install");
      writeFileSync(join(worktreeRoot, "package.json"), '{"name":"x"}');
      const { sandbox } = scriptedSandbox([
        {
          match: (o) => o.command.includes("install"),
          result: {
            stdout: "",
            stderr: "",
            exitCode: null,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: true,
          },
        },
        { match: () => true, result: passingTestSpawn },
      ]);
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const config: Partial<Config> = {
        setup: {
          command: "npm install",
          markerFile: "package.json",
          installedSentinel: "node_modules", // missing → setup must run
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime, config),
        runId: "abort-setup",
        worktreeRoot,
        sandbox,
        lastInstallStamp: stamp,
      });
      expect(result.status).toBe("idle");
      if (result.status === "idle") {
        expect(result.learnings).toContain("interrupted");
      }
    });
  });

  test("baseline-tests sandbox abort surfaces as interrupted, not a baseline discard", async () => {
    // Mirror of the setup-abort regression: a Ctrl+C during baseline tests
    // would previously land as a `phase: baseline` crash with a misleading
    // "timed out" error. The fix routes the abort flag through `runTests`
    // back to the orchestrator's interrupted short-circuit.
    await withWorktreeSetup("abort-baseline", async ({ worktreeRoot }) => {
      const { sandbox } = scriptedSandbox([
        {
          match: () => true,
          result: {
            stdout: "",
            stderr: "",
            exitCode: null,
            violations: { violations: [] } as unknown as SandboxedSpawnResult["violations"],
            timedOut: false,
            aborted: true,
          },
        },
      ]);
      const runtime: AgentRuntime = {
        async run() {
          throw new Error("agent must not run when baseline tests abort");
        },
      };
      const result = await runCycle({
        ...baseDeps(worktreeRoot, runtime),
        runId: "abort-baseline",
        worktreeRoot,
        sandbox,
      });
      expect(result.status).toBe("idle");
      if (result.status === "idle") {
        expect(result.learnings).toContain("interrupted");
      }
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — carriedBaseline reuse", () => {
  test("reuses carried tests when commit matches and no reinstall", async () => {
    await withCycleRepo({}, async (cwd) => {
      const checkpoint = await getCurrentCommitHash(cwd);
      const carried = {
        commit: checkpoint,
        tests: { passed: 123, failed: 0, skipped: 0, coverage: 100, raw: "carried", success: true },
        metrics: {},
        loc: 7,
      };
      // Scout idles so the cycle stops right after the baseline phase, where
      // the carried tests surface verbatim on `tests.baseline`.
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const result = await runCycle({ ...baseDeps(cwd, runtime), carriedBaseline: carried });
      expect(result.tests?.baseline?.passed).toBe(123);
    });
  });

  test("re-measures when the carried commit does not match", async () => {
    await withCycleRepo({}, async (cwd) => {
      const carried = {
        commit: "0000000000000000000000000000000000000000",
        tests: { passed: 123, failed: 0, skipped: 0, coverage: 100, raw: "carried", success: true },
        metrics: {},
        loc: 7,
      };
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const result = await runCycle({ ...baseDeps(cwd, runtime), carriedBaseline: carried });
      // Stale commit → the live suite runs; the default test script reports 5.
      expect(result.tests?.baseline?.passed).toBe(5);
    });
  });
});

describe.skipIf(SKIP_UNDER_OUTER_SANDBOX)("runCycle — onBaselineCaptured", () => {
  test("forwards post-work measurement on a keep", async () => {
    await withCycleRepo({}, async (cwd) => {
      // Keep-path runtime: Worker commits, Gatekeeper keeps.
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
            return {
              output: JSON.stringify(validKeepGate),
              tokensUsed: 80,
              durationMs: 50,
              status: "ok",
            };
          }
          throw new Error(`unexpected role ${role}`);
        },
      };
      let captured: CarriedBaseline | undefined;
      const result = await runCycle({
        ...baseDeps(cwd, runtime),
        onBaselineCaptured: (n) => {
          captured = n;
        },
      });
      expect(result.status).toBe("keep");
      const finalCommit = await getCurrentCommitHash(cwd);
      expect(captured?.commit).toBe(finalCommit);
    });
  });

  test("forwards baseline (checkpoint) on a discard", async () => {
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
      const checkpoint = await getCurrentCommitHash(cwd);
      let captured: CarriedBaseline | undefined;
      const result = await runCycle({
        ...baseDeps(cwd, runtime),
        onBaselineCaptured: (n) => {
          captured = n;
        },
      });
      expect(result.status).toBe("discard");
      expect(captured?.commit).toBe(checkpoint);
    });
  });

  test("forwards baseline on a scout idle", async () => {
    await withCycleRepo({}, async (cwd) => {
      const { runtime } = fakeRuntime([ok("scout", idleScout)]);
      const checkpoint = await getCurrentCommitHash(cwd);
      let captured: CarriedBaseline | undefined;
      await runCycle({
        ...baseDeps(cwd, runtime),
        onBaselineCaptured: (n) => {
          captured = n;
        },
      });
      expect(captured?.commit).toBe(checkpoint);
    });
  });

  test("fires nothing when the cycle crashes before a successful baseline", async () => {
    // Baseline-failure crash: the test command exits non-zero, so
    // `baseline.success === false` and the cycle returns at the "baseline"
    // phase before `nextCarry` is ever assigned. The callback must stay
    // silent — there is no measurement to seed the next cycle with.
    await withCycleRepo(
      {
        testScript: `#!/bin/sh
echo "test runner exploded"
exit 2
`,
      },
      async (cwd) => {
        const { runtime } = fakeRuntime([]);
        let captured: CarriedBaseline | undefined;
        let fired = false;
        const result = await runCycle({
          ...baseDeps(cwd, runtime),
          onBaselineCaptured: (n) => {
            fired = true;
            captured = n;
          },
        });
        expect(result.status).toBe("discard");
        expect(fired).toBe(false);
        expect(captured).toBeUndefined();
      },
    );
  });
});
