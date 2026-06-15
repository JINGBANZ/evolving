import { describe, expect, test } from "bun:test";
import {
  runAgent,
  runGatekeeper,
  runPrWriter,
  runRetrospector,
  runScout,
  runWorker,
} from "../../../src/agent-runtime/run-agent.js";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/runtime.js";
import type { AgentRole } from "../../../src/agent-runtime/types.js";
import type { SandboxedSpawnResult, SandboxManager } from "../../../src/sandbox/manager.js";
import { scoutOutput, scoutOutputJsonSchema } from "../../../src/schema/agent-output.js";
import type { Config } from "../../../src/schema/config.js";

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    version: 1,
    goal: "Improve UX of the app",
    testing: { command: "npm test" },
    runtime: {
      backend: "claude-code",
      timeoutMinutes: 15,
      timeBudget: { scout: 3, worker: 9, gatekeeper: 3 },
    },
    safety: { maxCyclesWithoutProgress: 5, maxTokensPerCycle: 100_000, maxTotalTokens: 1_000_000 },
    retrospect: { windowSize: 20 },
    metrics: {},
    ...overrides,
  };
}

const rolePrompts: Record<AgentRole, string> = {
  scout: "# Scout\nYou pick tasks.",
  worker: "# Worker\nYou implement.",
  gatekeeper: "# Gatekeeper\nYou judge.",
  retrospector: "# Retrospector\nYou suggest.",
  "pr-writer": "# PR Writer\nYou draft PRs.",
};

const logPath = "/tmp/evolving.log.jsonl";

interface RecordedCall {
  systemPrompt: string;
  input: string;
  timeoutMs: number;
  role?: AgentRole;
  logPath?: string;
  skillsDir?: string;
}

interface FakeRuntimeOptions {
  responses: AgentResult[];
}

function fakeRuntime(opts: FakeRuntimeOptions) {
  const calls: RecordedCall[] = [];
  let i = 0;
  const runtime: AgentRuntime = {
    async run(o: AgentRunOptions) {
      calls.push({
        systemPrompt: o.systemPrompt,
        input: o.input,
        timeoutMs: o.timeoutMs,
        role: o.role,
        logPath: o.logPath,
        skillsDir: o.skillsDir,
      });
      const r = opts.responses[i++];
      if (!r) throw new Error(`fake runtime ran out of responses at call ${i}`);
      return r;
    },
  };
  return { runtime, calls };
}

const validScoutTaskJson = JSON.stringify({
  kind: "task",
  what: "Add empty-input regression test for parser",
  why: "Empty input crashed in production last week",
  where: ["src/parser/index.ts"],
  successCriteria: "Parser handles empty input without throwing.",
  scopeJustification: "single function, ~15 lines",
});

function noopSandbox(): SandboxManager {
  return {
    async spawn(): Promise<SandboxedSpawnResult> {
      return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
        violations: {} as any,
        timedOut: false,
        aborted: false,
      };
    },
    // biome-ignore lint/suspicious/noExplicitAny: tests don't exercise the violations store
    violations: () => ({}) as any,
  };
}

const baseDeps = (runtime: AgentRuntime) => ({
  runtime,
  config: makeConfig(),
  rolePrompts,
  logPath,
  workingDir: "/tmp/work",
  preamble: { cycleNumber: 7, historySummary: "no prior cycles" },
  sandbox: noopSandbox(),
});

describe("runAgent — system-prompt assembly", () => {
  test("preamble includes goal, cycle number, autonomy framing, and JSON Schema", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 100, durationMs: 50, status: "ok" }],
    });
    await runScout(baseDeps(runtime), "Look around");

    expect(calls).toHaveLength(1);
    const sp = calls[0]?.systemPrompt ?? "";
    expect(sp).toContain("## Project goal");
    expect(sp).toContain("Improve UX of the app");
    expect(sp).toContain("## Cycle orientation");
    expect(sp).toContain("Current cycle: 7");
    expect(sp).toContain("## Autonomy");
    expect(sp).toContain("## Output schema");
    expect(sp).toContain('"kind"'); // schema mentions discriminator
    // role-specific prompt is appended
    expect(sp).toContain("# Scout");
    expect(sp).toContain("You pick tasks.");
  });

  test("uses the role's per-phase timeout from config", async () => {
    const config = makeConfig({
      runtime: {
        backend: "claude-code",
        timeoutMinutes: 30,
        timeBudget: { scout: 2, worker: 11, gatekeeper: 4 },
      },
    });
    const { runtime, calls } = fakeRuntime({
      responses: [
        { output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" },
        { output: '{"commitHash":"abc","notes":"."}', tokensUsed: 0, durationMs: 0, status: "ok" },
        {
          output: '{"status":"keep","reason":"ok","simplification":false,"learnings":"x"}',
          tokensUsed: 0,
          durationMs: 0,
          status: "ok",
        },
      ],
    });
    const deps = { ...baseDeps(runtime), config };
    await runScout(deps, "x");
    await runWorker(deps, "x");
    await runGatekeeper(deps, "x");
    expect(calls[0]?.timeoutMs).toBe(2 * 60_000);
    expect(calls[1]?.timeoutMs).toBe(11 * 60_000);
    expect(calls[2]?.timeoutMs).toBe(4 * 60_000);
  });

  test("retrospector falls through to the worker timeout", async () => {
    const config = makeConfig();
    const validRetro = JSON.stringify({ windowSize: 20, patterns: [], suggestions: [] });
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validRetro, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runRetrospector({ ...baseDeps(runtime), config }, "analyze");
    expect(calls[0]?.timeoutMs).toBe(9 * 60_000);
  });

  test("passes the role to the runtime so the adapter can scope itself", async () => {
    // Per ADR 019 the orchestrator no longer materializes a tool palette;
    // adapters scope themselves from `role` (and, for the Retrospector,
    // `logPath`).
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runScout(baseDeps(runtime), "x");
    expect(calls[0]?.role).toBe("scout");
  });
});

// The shared preamble + role prompt are concatenated by `assembleSystemPrompt`
// in run-agent.ts. There is no `${var}`-style template substitution from a
// string-keyed bag — every preamble field is a typed property the type system
// already requires. These tests pin that invariant: if anyone later introduces
// ad-hoc interpolation that silently renders `undefined` (or a literal
// `${var}`) when a key is missing, the assembled system prompt will leak the
// failure here before it ever ships to a model.
describe("runAgent — assembled prompt has no undefined / unresolved placeholders", () => {
  const placeholderRe = /\$\{[A-Za-z_][A-Za-z0-9_.]*\}/;

  function assertNoSubstitutionLeaks(s: string, label: string): void {
    expect(s, `${label} contains literal 'undefined'`).not.toContain("undefined");
    expect(s, `${label} contains '[object Object]'`).not.toContain("[object Object]");
    const m = s.match(placeholderRe);
    if (m) {
      throw new Error(
        `${label} contains unresolved placeholder '${m[0]}'. ` +
          "Prompt assembly must never emit raw template syntax — if substitution " +
          "is needed, route it through a typed helper that throws on missing keys.",
      );
    }
  }

  test("each role's assembled systemPrompt is leak-free across realistic preamble inputs", async () => {
    // Cover a spread of realistic preamble shapes: empty-history first cycle,
    // multi-line history with markdown, special characters in the goal, a
    // very-long history summary. Each is a plausible production input that a
    // sloppy interpolation would mishandle differently.
    const cases: Array<{ goal: string; cycleNumber: number; historySummary: string }> = [
      { goal: "Improve UX of the app", cycleNumber: 1, historySummary: "" },
      {
        goal: "Reduce p95 latency by 30%",
        cycleNumber: 42,
        historySummary: "- cycle 40: keep — added cache layer\n- cycle 41: discard — scope creep",
      },
      {
        goal: 'Goal with ${tricky} ${chars} and `backticks` and "quotes"',
        cycleNumber: 7,
        historySummary: "(no prior cycles)",
      },
      {
        goal: "X",
        cycleNumber: 999,
        historySummary: "line\n".repeat(100), // long but well-formed
      },
    ];

    const validRetro = JSON.stringify({ windowSize: 20, patterns: [], suggestions: [] });
    const validWorker = JSON.stringify({ commitHash: "abc", notes: "n" });
    const validGate = JSON.stringify({
      status: "keep",
      reason: "ok",
      simplification: false,
      learnings: "x",
    });

    for (const c of cases) {
      const { runtime, calls } = fakeRuntime({
        responses: [
          { output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: validWorker, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: validGate, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: validRetro, tokensUsed: 0, durationMs: 0, status: "ok" },
        ],
      });
      const deps = {
        runtime,
        config: makeConfig({ goal: c.goal }),
        rolePrompts,
        logPath,
        workingDir: "/tmp/work",
        preamble: { cycleNumber: c.cycleNumber, historySummary: c.historySummary },
        sandbox: noopSandbox(),
      };
      await runScout(deps, "scout input");
      await runWorker(deps, "worker input");
      await runGatekeeper(deps, "gatekeeper input");
      await runRetrospector(deps, "retrospector input");

      expect(calls).toHaveLength(4);
      for (const call of calls) {
        // The user-supplied goal contains literal `${tricky}` text on
        // purpose — that's content, not a substitution failure. Strip the
        // exact goal string before scanning for unresolved placeholders.
        const sanitized = call.systemPrompt.split(c.goal).join("<<GOAL>>");
        assertNoSubstitutionLeaks(sanitized, `cycle ${c.cycleNumber} systemPrompt`);
        // Sanity: the typed preamble fields were rendered, not their names.
        // Check on `sanitized` so a goal that happens to contain the cycle
        // digits can't make this pass vacuously.
        expect(sanitized).toContain(`Current cycle: ${c.cycleNumber}`);
      }
    }
  });

  test("empty history summary renders the explicit fallback, never 'undefined'", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const deps = {
      ...baseDeps(runtime),
      preamble: { cycleNumber: 1, historySummary: "" },
    };
    await runScout(deps, "x");
    const sp = calls[0]?.systemPrompt ?? "";
    expect(sp).toContain("(no prior cycles)");
    expect(sp).not.toContain("undefined");
  });
});

describe("runAgent — schema validation + retry", () => {
  test("ok path returns parsed structured output", async () => {
    const { runtime } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 100, durationMs: 50, status: "ok" }],
    });
    const result = await runScout(baseDeps(runtime), "find a task");
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
    expect(result.output.kind).toBe("task");
    if (result.output.kind === "task") {
      expect(result.output.what).toContain("regression test");
      expect(result.output.scopeJustification).toContain("single function");
    }
    expect(result.tokensUsed).toBe(100);
  });

  test("strips Markdown code fences before JSON.parse", async () => {
    const fenced = ["```json", validScoutTaskJson, "```"].join("\n");
    const { runtime } = fakeRuntime({
      responses: [{ output: fenced, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("ok");
  });

  test("extracts JSON when prose precedes a fenced block (no retry)", async () => {
    const prosey = `The work is committed. Re-emitting as valid JSON:\n\`\`\`json\n${validScoutTaskJson}\n\`\`\``;
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: prosey, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("ok");
    expect(calls).toHaveLength(1); // recovered without a retry
  });

  test("extracts JSON when prose precedes a bare object (no retry)", async () => {
    const prosey = `The commit exists. Re-emitting as valid JSON. ${validScoutTaskJson}`;
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: prosey, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("ok");
    expect(calls).toHaveLength(1);
  });

  test("prefers the last balanced object when earlier braces appear in prose", async () => {
    const prosey = `I considered {kind: idle} but chose a task. ${validScoutTaskJson}`;
    const { runtime } = fakeRuntime({
      responses: [{ output: prosey, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
    expect(result.output.kind).toBe("task");
  });

  test("retries once with the Zod error in the follow-up input", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [
        // First: missing `kind` field.
        {
          output: JSON.stringify({ what: "x", why: "y" }),
          tokensUsed: 50,
          durationMs: 25,
          status: "ok",
        },
        // Second: valid.
        { output: validScoutTaskJson, tokensUsed: 60, durationMs: 30, status: "ok" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "find a task");
    expect(result.kind).toBe("ok");
    expect(result.tokensUsed).toBe(110); // 50 + 60
    expect(result.durationMs).toBe(55); // 25 + 30
    expect(calls).toHaveLength(2);
    const retryInput = calls[1]?.input ?? "";
    expect(retryInput).toContain("did not parse");
    expect(retryInput).toContain("find a task"); // original task preserved
  });

  test("reports the schema error (not 'not valid JSON') for prose-wrapped valid JSON that fails the schema", async () => {
    const proseyBadSchema = `Re-emitting as valid JSON. ${JSON.stringify({ what: "x", why: "y" })}`;
    const { runtime } = fakeRuntime({
      responses: [
        { output: proseyBadSchema, tokensUsed: 10, durationMs: 5, status: "ok" },
        { output: proseyBadSchema, tokensUsed: 10, durationMs: 5, status: "ok" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("schema-failed");
    if (result.kind === "schema-failed") {
      expect(result.zodError).not.toContain("not valid JSON");
      expect(result.zodError).toContain("kind"); // the missing required field
    }
  });

  test("returns kind: schema-failed when the second attempt also fails", async () => {
    const { runtime } = fakeRuntime({
      responses: [
        { output: "{ not json", tokensUsed: 10, durationMs: 5, status: "ok" },
        { output: "still not json", tokensUsed: 10, durationMs: 5, status: "ok" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("schema-failed");
    if (result.kind === "schema-failed") {
      expect(result.zodError).toContain("not valid JSON");
      expect(result.tokensUsed).toBe(20);
    }
  });

  test("returns kind: schema-failed when JSON parses but doesn't match schema on retry", async () => {
    const { runtime } = fakeRuntime({
      responses: [
        { output: "{}", tokensUsed: 10, durationMs: 5, status: "ok" },
        // Still missing required fields.
        { output: '{"kind":"idle"}', tokensUsed: 10, durationMs: 5, status: "ok" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("schema-failed");
    if (result.kind === "schema-failed") {
      expect(result.zodError).toContain("learnings");
    }
  });
});

describe("runAgent — runtime failure passthrough", () => {
  test("first-call timeout maps to runtime-failed without a retry", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: "", tokensUsed: 0, durationMs: 100, status: "timeout" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("runtime-failed");
    if (result.kind === "runtime-failed") expect(result.runtimeStatus).toBe("timeout");
    expect(calls).toHaveLength(1); // no retry on runtime failure
  });

  test("first-call error maps to runtime-failed and does not double-count tokens", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: "boom", tokensUsed: 42, durationMs: 99, status: "error" }],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("runtime-failed");
    if (result.kind === "runtime-failed") {
      expect(result.runtimeStatus).toBe("error");
      // Critical: do NOT sum a phantom retry — totals come from the single call.
      expect(result.tokensUsed).toBe(42);
      expect(result.durationMs).toBe(99);
      expect(result.rawOutput).toBe("boom");
      // No prior schema failure — the field stays undefined.
      expect(result.previousSchemaError).toBeUndefined();
    }
    expect(calls).toHaveLength(1);
  });

  test("retry-call error maps to runtime-failed and accumulates totals", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [
        { output: "{ bad", tokensUsed: 5, durationMs: 10, status: "ok" },
        { output: "boom", tokensUsed: 7, durationMs: 12, status: "error" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("runtime-failed");
    if (result.kind === "runtime-failed") {
      expect(result.runtimeStatus).toBe("error");
      expect(result.tokensUsed).toBe(12);
      expect(result.durationMs).toBe(22);
      // Causation preservation: the original schema error must be retained
      // so the cycle log can attribute "bad output then runtime failed."
      expect(result.previousSchemaError).toContain("not valid JSON");
      expect(result.rawOutput).toBe("boom");
    }
    expect(calls).toHaveLength(2);
  });

  test("retry-call timeout maps to runtime-failed with the schema cause preserved", async () => {
    const { runtime } = fakeRuntime({
      responses: [
        { output: "{}", tokensUsed: 5, durationMs: 10, status: "ok" }, // schema-fails
        { output: "", tokensUsed: 0, durationMs: 100, status: "timeout" },
      ],
    });
    const result = await runScout(baseDeps(runtime), "x");
    expect(result.kind).toBe("runtime-failed");
    if (result.kind === "runtime-failed") {
      expect(result.runtimeStatus).toBe("timeout");
      expect(result.previousSchemaError).toBeTruthy();
    }
  });
});

describe("runAgent — logPath role gating", () => {
  test("retrospector role populates AgentRunOptions.logPath from RunAgentBase.logPath", async () => {
    const validRetro = JSON.stringify({ windowSize: 20, patterns: [], suggestions: [] });
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validRetro, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runRetrospector(baseDeps(runtime), "analyze");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.role).toBe("retrospector");
    expect(calls[0]?.logPath).toBe("/tmp/evolving.log.jsonl");
  });

  test("scout role leaves AgentRunOptions.logPath undefined", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runScout(baseDeps(runtime), "x");
    expect(calls[0]?.role).toBe("scout");
    expect(calls[0]?.logPath).toBeUndefined();
  });

  test("worker and gatekeeper roles leave AgentRunOptions.logPath undefined", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [
        { output: '{"commitHash":"abc","notes":"."}', tokensUsed: 0, durationMs: 0, status: "ok" },
        {
          output: '{"status":"keep","reason":"ok","simplification":false,"learnings":"x"}',
          tokensUsed: 0,
          durationMs: 0,
          status: "ok",
        },
      ],
    });
    await runWorker(baseDeps(runtime), "x");
    await runGatekeeper(baseDeps(runtime), "x");
    expect(calls[0]?.role).toBe("worker");
    expect(calls[0]?.logPath).toBeUndefined();
    expect(calls[1]?.role).toBe("gatekeeper");
    expect(calls[1]?.logPath).toBeUndefined();
  });

  test("retrospector retry call also carries logPath (both attempts gated by role, not call number)", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [
        // First retry-eligible: malformed retro output.
        { output: "{ broken", tokensUsed: 1, durationMs: 1, status: "ok" },
        {
          output: JSON.stringify({ windowSize: 20, patterns: [], suggestions: [] }),
          tokensUsed: 1,
          durationMs: 1,
          status: "ok",
        },
      ],
    });
    await runRetrospector(baseDeps(runtime), "analyze");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.logPath).toBe("/tmp/evolving.log.jsonl");
    expect(calls[1]?.logPath).toBe("/tmp/evolving.log.jsonl");
  });
});

describe("runAgent — skills dir role gating", () => {
  const withSkills = (runtime: AgentRuntime) => ({
    ...baseDeps(runtime),
    skillsBaseDir: "/repo/.evolving/skills",
  });

  test("scout/worker/gatekeeper get <base>/<role>; off-pipeline roles get none", async () => {
    const cases: {
      run: (deps: ReturnType<typeof withSkills>) => Promise<unknown>;
      expect: string | undefined;
    }[] = [
      { run: (d) => runScout(d, "x"), expect: "/repo/.evolving/skills/scout" },
      { run: (d) => runWorker(d, "x"), expect: "/repo/.evolving/skills/worker" },
      { run: (d) => runGatekeeper(d, "x"), expect: "/repo/.evolving/skills/gatekeeper" },
      { run: (d) => runRetrospector(d, "x"), expect: undefined },
      { run: (d) => runPrWriter(d, "x"), expect: undefined },
    ];
    const responseFor: Record<string, string> = {
      scout: validScoutTaskJson,
      worker: '{"commitHash":"abc","notes":"."}',
      gatekeeper: '{"status":"keep","reason":"ok","simplification":false,"learnings":"x"}',
      retrospector: JSON.stringify({ windowSize: 20, patterns: [], suggestions: [] }),
      "pr-writer": JSON.stringify({ title: "t", body: "b" }),
    };
    for (const c of cases) {
      // One generic response keyed off whichever role runs; each case runs one role.
      const { runtime, calls } = fakeRuntime({
        responses: [
          { output: responseFor.scout, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: responseFor.worker, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: responseFor.gatekeeper, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: responseFor.retrospector, tokensUsed: 0, durationMs: 0, status: "ok" },
          { output: responseFor["pr-writer"], tokensUsed: 0, durationMs: 0, status: "ok" },
        ],
      });
      await c.run(withSkills(runtime));
      expect(calls[0]?.skillsDir).toBe(c.expect);
    }
  });

  test("no skillsBaseDir configured → skillsDir stays undefined for in-pipeline roles", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runScout(baseDeps(runtime), "x");
    expect(calls[0]?.skillsDir).toBeUndefined();
  });

  test("configuring skills does NOT widen the system prompt (no prompt pollution)", async () => {
    // The load-bearing invariant of the skills design (`wiki/skills.md`): skills reach the adapter via
    // `skillsDir`, never via the assembled system prompt. Same role + input
    // with vs without a skills root must produce a byte-identical prompt.
    const ok = { output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" } as const;
    const withSkills = fakeRuntime({ responses: [ok] });
    await runScout(
      { ...baseDeps(withSkills.runtime), skillsBaseDir: "/repo/.evolving/skills" },
      "x",
    );
    const without = fakeRuntime({ responses: [ok] });
    await runScout(baseDeps(without.runtime), "x");

    expect(withSkills.calls[0]?.systemPrompt).toBe(without.calls[0]?.systemPrompt);
    // ...and the only observable difference is the side-channel skillsDir.
    expect(withSkills.calls[0]?.skillsDir).toBe("/repo/.evolving/skills/scout");
    expect(without.calls[0]?.skillsDir).toBeUndefined();
  });
});

describe("runAgent — AbortSignal plumbing", () => {
  test("forwards the caller's signal verbatim into runtime.run", async () => {
    const controller = new AbortController();
    const seenSignals: (AbortSignal | undefined)[] = [];
    const runtime: AgentRuntime = {
      async run(o: AgentRunOptions) {
        seenSignals.push(o.signal);
        return { output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" };
      },
    };
    await runScout({ ...baseDeps(runtime), signal: controller.signal }, "x");
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]).toBe(controller.signal);
  });

  test("aborted runtime result surfaces as kind: aborted (not runtime-failed)", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: "", tokensUsed: 12, durationMs: 34, status: "aborted" }],
    });
    const controller = new AbortController();
    const result = await runScout({ ...baseDeps(runtime), signal: controller.signal }, "x");
    expect(result.kind).toBe("aborted");
    if (result.kind === "aborted") {
      expect(result.rawOutput).toBe("");
      expect(result.tokensUsed).toBe(12);
      expect(result.durationMs).toBe(34);
    }
    // Critical: the abort must NOT trigger a schema-retry. Exactly one
    // runtime call should have been made.
    expect(calls).toHaveLength(1);
  });

  test("pre-aborted signal short-circuits without calling the runtime at all", async () => {
    const { runtime, calls } = fakeRuntime({ responses: [] });
    const controller = new AbortController();
    controller.abort();
    const result = await runScout({ ...baseDeps(runtime), signal: controller.signal }, "x");
    expect(result.kind).toBe("aborted");
    // Zero runtime calls — the pre-flight check fired.
    expect(calls).toHaveLength(0);
  });

  test("abort between first call and retry is honored (no retry runtime call)", async () => {
    // First call returns ok-but-schema-malformed; runAgent normally retries.
    // But if the signal is aborted before the retry runs, we honor the abort
    // and skip the retry — caller said stop.
    const controller = new AbortController();
    let callCount = 0;
    const runtime: AgentRuntime = {
      async run(_o: AgentRunOptions) {
        callCount += 1;
        if (callCount === 1) {
          // Fire abort after the first call resolves; the retry guard should
          // see signal.aborted === true and bail before issuing call #2.
          controller.abort();
          return { output: "{ not json", tokensUsed: 5, durationMs: 10, status: "ok" };
        }
        throw new Error("retry must not run — abort was set between calls");
      },
    };
    const result = await runScout({ ...baseDeps(runtime), signal: controller.signal }, "x");
    expect(result.kind).toBe("aborted");
    if (result.kind === "aborted") {
      // Token accounting reflects the one call that did execute.
      expect(result.tokensUsed).toBe(5);
      expect(result.durationMs).toBe(10);
    }
    expect(callCount).toBe(1);
  });
});

describe("runPrWriter — off-pipeline PR-writer wrapper", () => {
  const validPrJson = JSON.stringify({
    title: "feat(parser): support empty input",
    body: "Adds an early-return guard.\n\n## Commits\n- abc1234 add guard\n\n## Test plan\n- [ ] `bun run gate`",
  });

  test("ok path returns parsed structured output", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validPrJson, tokensUsed: 200, durationMs: 80, status: "ok" }],
    });
    const result = await runPrWriter(baseDeps(runtime), "commits + diff summary");
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
    expect(result.output.title).toContain("feat(parser)");
    expect(result.output.body).toContain("## Test plan");
    expect(result.tokensUsed).toBe(200);
    expect(calls[0]?.role).toBe("pr-writer");
    // Off-pipeline like the retrospector: no `logPath` is gated through.
    expect(calls[0]?.logPath).toBeUndefined();
  });

  test("falls through to the worker timeout (off-pipeline budget)", async () => {
    const config = makeConfig({
      runtime: {
        backend: "claude-code",
        timeoutMinutes: 30,
        timeBudget: { scout: 2, worker: 13, gatekeeper: 4 },
      },
    });
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: validPrJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    await runPrWriter({ ...baseDeps(runtime), config }, "x");
    expect(calls[0]?.timeoutMs).toBe(13 * 60_000);
  });

  test("missing `body` triggers the schema-retry path", async () => {
    const malformed = JSON.stringify({ title: "feat: x" });
    const { runtime, calls } = fakeRuntime({
      responses: [
        { output: malformed, tokensUsed: 10, durationMs: 5, status: "ok" },
        { output: validPrJson, tokensUsed: 20, durationMs: 10, status: "ok" },
      ],
    });
    const result = await runPrWriter(baseDeps(runtime), "commits + diff");
    expect(result.kind).toBe("ok");
    expect(calls).toHaveLength(2);
    const retryInput = calls[1]?.input ?? "";
    expect(retryInput).toContain("did not parse");
    // The Zod error should mention the missing `body` field by name.
    expect(retryInput).toContain("body");
    expect(retryInput).toContain("commits + diff"); // original task preserved
    expect(result.tokensUsed).toBe(30);
    expect(result.durationMs).toBe(15);
  });

  test("schema-failed when both attempts emit malformed output", async () => {
    const { runtime } = fakeRuntime({
      responses: [
        { output: "{}", tokensUsed: 5, durationMs: 5, status: "ok" },
        { output: '{"title":""}', tokensUsed: 5, durationMs: 5, status: "ok" },
      ],
    });
    const result = await runPrWriter(baseDeps(runtime), "x");
    expect(result.kind).toBe("schema-failed");
    if (result.kind === "schema-failed") {
      // Either the empty title or the missing body — both are valid surfaces
      // for the error string. Pinning on "title" or "body" is enough.
      expect(result.zodError).toMatch(/title|body/);
    }
  });

  test("aborted runtime result surfaces as kind: aborted (no schema retry)", async () => {
    const { runtime, calls } = fakeRuntime({
      responses: [{ output: "", tokensUsed: 4, durationMs: 8, status: "aborted" }],
    });
    const controller = new AbortController();
    const result = await runPrWriter({ ...baseDeps(runtime), signal: controller.signal }, "x");
    expect(result.kind).toBe("aborted");
    expect(calls).toHaveLength(1);
  });
});

describe("runAgent — generic entry point", () => {
  test("can be invoked directly with a custom schema", async () => {
    const { runtime } = fakeRuntime({
      responses: [{ output: validScoutTaskJson, tokensUsed: 0, durationMs: 0, status: "ok" }],
    });
    const result = await runAgent({
      ...baseDeps(runtime),
      role: "scout",
      input: "x",
      schema: scoutOutput,
      jsonSchema: scoutOutputJsonSchema,
    });
    expect(result.kind).toBe("ok");
  });
});
