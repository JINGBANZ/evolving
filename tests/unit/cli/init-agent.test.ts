import { describe, expect, test } from "bun:test";
import type {
  AgentResult,
  AgentRunOptions,
  AgentRuntime,
} from "../../../src/agent-runtime/types.js";
import {
  defaultRunInitAgent,
  InitAgentError,
  type RunInitAgentArgs,
} from "../../../src/cli/init-agent.js";
import type { Config } from "../../../src/schema/config.js";

const RUNTIME_BLOCK: Config["runtime"] = {
  backend: "claude-code",
  timeoutMinutes: 15,
  timeBudget: { scout: 5, worker: 9, gatekeeper: 3 },
};

/** A queued fake runtime: each `run()` returns the next scripted result and
 * records the options it was called with. */
function fakeRuntime(results: AgentResult[]): {
  runtime: AgentRuntime;
  calls: AgentRunOptions[];
} {
  const calls: AgentRunOptions[] = [];
  let i = 0;
  return {
    calls,
    runtime: {
      run: async (opts) => {
        calls.push(opts);
        const r = results[i++];
        if (!r) throw new Error("fakeRuntime exhausted");
        return r;
      },
    },
  };
}

function ok(output: string): AgentResult {
  return { output, tokensUsed: 1, durationMs: 1, status: "ok" };
}

function failed(status: AgentResult["status"]): AgentResult {
  return { output: "boom", tokensUsed: 0, durationMs: 1, status };
}

const VALID = JSON.stringify({
  goal: "Improve test coverage of src/auth.",
  testCommand: "bun test",
});

function baseArgs(runtime: AgentRuntime, extra: Partial<RunInitAgentArgs> = {}): RunInitAgentArgs {
  return {
    rawGoal: "make auth better",
    runtime: RUNTIME_BLOCK,
    worktreeRoot: "/tmp/wt",
    agentRuntime: runtime,
    ...extra,
  };
}

describe("defaultRunInitAgent", () => {
  test("returns the parsed handoff on valid first output", async () => {
    const { runtime, calls } = fakeRuntime([ok(VALID)]);
    const result = await defaultRunInitAgent(baseArgs(runtime));
    expect(result).toEqual({
      goal: "Improve test coverage of src/auth.",
      testCommand: "bun test",
    });
    // One call, issued read-only as scout in the worktree.
    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe("scout");
    expect(calls[0].workingDir).toBe("/tmp/wt");
  });

  test("extracts JSON embedded in prose", async () => {
    const { runtime } = fakeRuntime([ok(`Here you go:\n\`\`\`json\n${VALID}\n\`\`\``)]);
    const result = await defaultRunInitAgent(baseArgs(runtime));
    expect(result.testCommand).toBe("bun test");
  });

  test("retries once on malformed output, then succeeds", async () => {
    const { runtime, calls } = fakeRuntime([ok("not json at all"), ok(VALID)]);
    const result = await defaultRunInitAgent(baseArgs(runtime));
    expect(result.goal).toBe("Improve test coverage of src/auth.");
    expect(calls).toHaveLength(2);
    // The retry turn feeds the parse error back as the next user message.
    expect(calls[1].input).toContain("did not parse");
  });

  test("throws InitAgentError when the retry is also malformed", async () => {
    const { runtime } = fakeRuntime([ok("nope"), ok("still nope")]);
    await expect(defaultRunInitAgent(baseArgs(runtime))).rejects.toBeInstanceOf(InitAgentError);
  });

  test("throws InitAgentError when the first run fails", async () => {
    const { runtime, calls } = fakeRuntime([failed("timeout")]);
    await expect(defaultRunInitAgent(baseArgs(runtime))).rejects.toBeInstanceOf(InitAgentError);
    // No retry after a runtime failure on the first attempt.
    expect(calls).toHaveLength(1);
  });

  test("throws InitAgentError when the retry run fails", async () => {
    const { runtime } = fakeRuntime([ok("bad"), failed("error")]);
    await expect(defaultRunInitAgent(baseArgs(runtime))).rejects.toBeInstanceOf(InitAgentError);
  });

  test("threads the setup hint and refinement feedback into the input", async () => {
    const { runtime, calls } = fakeRuntime([ok(VALID)]);
    await defaultRunInitAgent(
      baseArgs(runtime, {
        setupCommand: "bun install",
        feedback: "focus on the login flow",
        previousGoal: "Improve auth.",
      }),
    );
    expect(calls[0].input).toContain("bun install");
    expect(calls[0].input).toContain("focus on the login flow");
    expect(calls[0].input).toContain("Improve auth.");
  });
});
