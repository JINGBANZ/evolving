import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkCodexHome } from "../../../src/agent-runtime/adapters/codex.js";
import {
  type AgentRunOptions,
  createCodexRuntime,
  type SpawnFn,
} from "../../../src/agent-runtime/runtime.js";
import type { AgentActivityEvent } from "../../../src/agent-runtime/types.js";

// Minimal fake of the slice of ChildProcess the adapter uses: stdout+stderr
// readable streams with `setEncoding` and `on('data', ...)`, plus the parent
// `once('close', code)` / `once('error', err)` lifecycle.
interface FakeChild {
  stdout: EventEmitter & { setEncoding: (e: string) => void };
  stderr: EventEmitter & { setEncoding: (e: string) => void };
  // Codex never receives stdin input; the adapter closes it so codex gets EOF
  // instead of blocking. `ended` records that the adapter called `.end()`.
  stdin: { end: () => void; ended: boolean };
  emitClose: (code: number | null) => void;
  emitError: (err: Error) => void;
  once: (event: string, handler: (arg: unknown) => void) => FakeChild;
  on: (event: string, handler: (arg: unknown) => void) => FakeChild;
}

function makeFakeChild(): FakeChild {
  const events = new EventEmitter();
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stdin = {
    ended: false,
    end() {
      this.ended = true;
    },
  };
  const fake: FakeChild = {
    stdout,
    stderr,
    stdin,
    emitClose: (code) => events.emit("close", code),
    emitError: (err) => events.emit("error", err),
    once: (event, handler) => {
      events.once(event, handler);
      return fake;
    },
    on: (event, handler) => {
      events.on(event, handler);
      return fake;
    },
  };
  return fake;
}

const baseOpts = (overrides: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  systemPrompt: "you are an agent",
  input: "do the thing",
  timeoutMs: 5_000,
  workingDir: "/tmp/work",
  ...overrides,
});

describe("createCodexRuntime — argv assembly", () => {
  test("passes model, working dir, and read-only sandbox by default", async () => {
    const seen: { command: string; args: readonly string[]; cwd: string }[] = [];
    const spawnFn: SpawnFn = (command, args, options) => {
      seen.push({ command, args, cwd: options.cwd });
      const child = makeFakeChild();
      // Resolve on next tick so the adapter's listeners are attached first.
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok": true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };

    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    await runtime.run(baseOpts());

    expect(seen).toHaveLength(1);
    const call = seen[0];
    if (!call) throw new Error("expected one spawn");
    expect(call.command).toBe("codex");
    expect(call.args).toContain("exec");
    expect(call.args).toContain("--cd");
    expect(call.args).toContain("/tmp/work");
    expect(call.args).toContain("--model");
    expect(call.args).toContain("gpt-5-codex");
    expect(call.args).toContain("--sandbox");
    expect(call.args).toContain("read-only");
    expect(call.args).toContain("--ephemeral");
    expect(call.args).toContain("--json");
    // Composed input is the trailing positional arg.
    expect(call.args[call.args.length - 1]).toContain("you are an agent");
    expect(call.args[call.args.length - 1]).toContain("do the thing");
  });

  test("closes the child's stdin so codex gets EOF instead of blocking on it", async () => {
    let child: FakeChild | undefined;
    const spawnFn: SpawnFn = () => {
      child = makeFakeChild();
      queueMicrotask(() => (child as FakeChild).emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ spawnFn });
    await runtime.run(baseOpts());

    expect(child?.stdin.ended).toBe(true);
  });

  test("worker role maps to --sandbox=workspace-write", async () => {
    let captured: readonly string[] = [];
    const spawnFn: SpawnFn = (_cmd, args) => {
      captured = args;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    await runtime.run(baseOpts({ role: "worker" }));

    const i = captured.indexOf("--sandbox");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(captured[i + 1]).toBe("workspace-write");
  });

  test("scout / gatekeeper / retrospector all map to --sandbox=read-only", async () => {
    for (const role of ["scout", "gatekeeper", "retrospector"] as const) {
      let captured: readonly string[] = [];
      const spawnFn: SpawnFn = (_cmd, args) => {
        captured = args;
        const child = makeFakeChild();
        queueMicrotask(() => child.emitClose(0));
        return child as unknown as ReturnType<SpawnFn>;
      };
      const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
      await runtime.run(baseOpts({ role }));
      const i = captured.indexOf("--sandbox");
      expect(captured[i + 1]).toBe("read-only");
    }
  });

  test("honors a custom binary path", async () => {
    let captured = "";
    const spawnFn: SpawnFn = (cmd) => {
      captured = cmd;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({
      model: "gpt-5-codex",
      binary: "/usr/local/bin/codex",
      spawnFn,
    });
    await runtime.run(baseOpts());
    expect(captured).toBe("/usr/local/bin/codex");
  });

  test("omits --model when no model is configured, letting codex pick its default", async () => {
    let captured: readonly string[] = [];
    const spawnFn: SpawnFn = (_cmd, args) => {
      captured = args;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ spawnFn });
    await runtime.run(baseOpts());
    expect(captured).not.toContain("--model");
  });
});

describe("createCodexRuntime — skills staging", () => {
  // Codex has no flag to load an external skill; it only scans discovery roots.
  // The adapter stages the phase's skills into a throwaway CODEX_HOME's
  // `skills/` (symlinking the real codex home for auth) and leaves HOME real so
  // the Worker's git commits keep their identity. Verified against codex-cli
  // 0.138.0. Args carry no `-c skills.config`.
  function makeSkillsDir(names: string[], opts: { withoutSkillMd?: string[] } = {}): string {
    const root = mkdtempSync(join(tmpdir(), "evolving-codex-skills-"));
    for (const name of names) {
      mkdirSync(join(root, name), { recursive: true });
      if (!opts.withoutSkillMd?.includes(name)) {
        writeFileSync(join(root, name, "SKILL.md"), `# ${name}\n`);
      }
    }
    return root;
  }

  interface Captured {
    args: readonly string[];
    env: NodeJS.ProcessEnv | undefined;
    stagedSkills: string[] | null; // entries under <CODEX_HOME>/skills, read before cleanup
  }

  function run(opts: Partial<AgentRunOptions>): Promise<Captured> {
    return new Promise((resolve) => {
      const captured: Captured = { args: [], env: undefined, stagedSkills: null };
      const spawnFn: SpawnFn = (_cmd, args, options) => {
        captured.args = args;
        captured.env = options.env;
        // Read the staged dir synchronously, before the adapter's finally
        // cleanup removes it.
        const codexHome = options.env?.CODEX_HOME;
        if (codexHome) {
          try {
            captured.stagedSkills = readdirSync(join(codexHome, "skills"));
          } catch {
            captured.stagedSkills = [];
          }
        }
        const child = makeFakeChild();
        queueMicrotask(() => child.emitClose(0));
        return child as unknown as ReturnType<SpawnFn>;
      };
      createCodexRuntime({ model: "gpt-5-codex", spawnFn })
        .run(baseOpts(opts))
        .then(() => resolve(captured));
    });
  }

  test("stages SKILL.md skills under a temp CODEX_HOME, leaves HOME real; no -c", async () => {
    const skillsDir = makeSkillsDir(["alpha", "bare"], { withoutSkillMd: ["bare"] });
    try {
      const c = await run({ role: "worker", skillsDir });
      expect(typeof c.env?.CODEX_HOME).toBe("string");
      expect(c.env?.CODEX_HOME).not.toBe(skillsDir); // a fresh temp dir, not the source
      // HOME is NOT overridden — the Worker's git identity (~/.gitconfig) must
      // keep resolving, so it stays whatever the parent process has.
      expect(c.env?.HOME).toBe(process.env.HOME);
      // Only the real skill staged; the SKILL.md-less `bare` dir is skipped.
      expect(c.stagedSkills?.sort()).toEqual(["alpha"]);
      expect(c.args).not.toContain("-c");
    } finally {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  test("no skillsDir → no env override and no skills args", async () => {
    const c = await run({ role: "worker" });
    expect(c.env).toBeUndefined();
    expect(c.args).not.toContain("-c");
  });

  test("a skills dir with no SKILL.md skills → no env override", async () => {
    const skillsDir = makeSkillsDir(["not-a-skill"], { withoutSkillMd: ["not-a-skill"] });
    try {
      const c = await run({ role: "worker", skillsDir });
      expect(c.env).toBeUndefined();
    } finally {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });
});

describe("linkCodexHome", () => {
  test("symlinks the real codex home's entries (except skills) into the staging dir", () => {
    const realHome = mkdtempSync(join(tmpdir(), "evolving-realcodex-"));
    const staging = mkdtempSync(join(tmpdir(), "evolving-staging-"));
    try {
      writeFileSync(join(realHome, "auth.json"), "{}");
      writeFileSync(join(realHome, "config.toml"), "");
      mkdirSync(join(realHome, "skills", "user-skill"), { recursive: true }); // must NOT be linked
      // staging already holds our own skills/ (as the adapter sets up).
      mkdirSync(join(staging, "skills"), { recursive: true });

      linkCodexHome(staging, realHome);

      // auth + config are symlinked in; the user's skills/ is left to ours.
      expect(lstatSync(join(staging, "auth.json")).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(staging, "config.toml")).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(staging, "skills")).isSymbolicLink()).toBe(false); // ours, not a link
      expect(readdirSync(join(staging, "skills"))).toEqual([]); // user-skill NOT pulled in
    } finally {
      rmSync(realHome, { recursive: true, force: true });
      rmSync(staging, { recursive: true, force: true });
    }
  });

  test("a missing real codex home is a no-op (no throw)", () => {
    const staging = mkdtempSync(join(tmpdir(), "evolving-staging-"));
    try {
      expect(() => linkCodexHome(staging, "/no/such/codex/home")).not.toThrow();
      expect(readdirSync(staging)).toEqual([]);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });

  test("an entry whose name already exists in staging is skipped, not fatal", () => {
    const realHome = mkdtempSync(join(tmpdir(), "evolving-realcodex-"));
    const staging = mkdtempSync(join(tmpdir(), "evolving-staging-"));
    try {
      writeFileSync(join(realHome, "auth.json"), "{}");
      writeFileSync(join(staging, "auth.json"), "pre-existing"); // collision
      expect(() => linkCodexHome(staging, realHome)).not.toThrow();
      // The pre-existing file is untouched (symlink creation was skipped).
      expect(lstatSync(join(staging, "auth.json")).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(realHome, { recursive: true, force: true });
      rmSync(staging, { recursive: true, force: true });
    }
  });
});

describe("createCodexRuntime — output extraction", () => {
  test("status: ok with the final agent_message text and summed usage", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "thread.started", thread_id: "t1" })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "turn.started" })}\n${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "first chunk" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "final answer" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "turn.completed",
            usage: { input_tokens: 100, output_tokens: 50 },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    // Last agent_message wins — that's the final text.
    expect(result.output).toBe("final answer");
    expect(result.tokensUsed).toBe(150);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("sums tokens across multiple turn.completed events", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 7 } })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.tokensUsed).toBe(42);
  });

  test("non-zero exit maps to status: error with diagnostic output", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "error", message: "model refused: schema violation" })}\n`,
        );
        child.stderr.emit("data", "tail of stderr line\n");
        child.emitClose(7);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("codex exec exited 7");
    expect(result.output).toContain("model refused");
    expect(result.output).toContain("tail of stderr line");
  });

  test("non-zero exit without an error event still surfaces a useful diagnostic", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(2));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
    expect(result.output).toContain("codex exec exited 2");
    expect(result.output).toContain("no error event");
  });

  test("malformed JSONL lines are tolerated", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", "not json at all\n");
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "still got the answer" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("ok");
    expect(result.output).toBe("still got the answer");
    expect(result.tokensUsed).toBe(2);
  });

  test("residue line without trailing newline is parsed on close", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        // Last line has no trailing newline.
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "final" },
          })}`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.output).toBe("final");
  });

  test("emit('error') on the child surfaces as status: error", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emitError(new Error("ENOENT: codex not on PATH")));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
  });

  test("a synchronous spawn() throw maps to status: error", async () => {
    const spawnFn: SpawnFn = () => {
      throw new Error("spawn ENOENT: codex");
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
    expect(result.output).toContain("spawn ENOENT");
  });
});

describe("createCodexRuntime — activity streaming", () => {
  test("forwards item.started for tool-style items as tool-use activity", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        // Tool-style items: command_execution, file_change, web_search,
        // mcp_tool_call, plan_update. Each emits item.started → activity
        // event. Bookkeeping fields (`id`, `status`, `type`) are stripped
        // from `input` so the CLI's heuristic formatter sees only the
        // meaningful payload.
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.started",
            item: {
              id: "item_1",
              type: "command_execution",
              command: "bash -lc ls",
              status: "in_progress",
            },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.started",
            item: { id: "item_2", type: "web_search", query: "vercel ai sdk v6" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok":true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const seen: AgentActivityEvent[] = [];
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    await runtime.run(baseOpts({ onActivity: (e) => seen.push(e) }));
    expect(seen).toEqual([
      { kind: "tool-use", tool: "command_execution", input: { command: "bash -lc ls" } },
      { kind: "tool-use", tool: "web_search", input: { query: "vercel ai sdk v6" } },
    ]);
  });

  test("forwards reasoning item.completed as assistant-text activity", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "reasoning", text: "I'll start by listing the directory." },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok":true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const seen: AgentActivityEvent[] = [];
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    await runtime.run(baseOpts({ onActivity: (e) => seen.push(e) }));
    expect(seen).toEqual([
      { kind: "assistant-text", text: "I'll start by listing the directory." },
    ]);
  });

  test("agent_message and text-style items do not double-emit on item.started", async () => {
    // Codex's started event for agent_message / reasoning carries no useful
    // payload yet (the text only lands on item.completed). Translating
    // started→activity for those types would surface an empty event.
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.started",
            item: { id: "item_1", type: "agent_message", status: "in_progress" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.started",
            item: { id: "item_2", type: "reasoning", status: "in_progress" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok":true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const seen: AgentActivityEvent[] = [];
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    await runtime.run(baseOpts({ onActivity: (e) => seen.push(e) }));
    expect(seen).toEqual([]);
  });

  test("item.started with missing or non-string type is silently dropped", async () => {
    // Defensive: a malformed item (no `type`, or `type` not a string) must
    // not crash the adapter or emit a malformed activity event. Codex sometimes
    // prints non-spec lines during boot, and forward-compat shapes may
    // omit fields the adapter doesn't recognize.
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "item.started", item: { command: "ls" } })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({ type: "item.started", item: { type: null, command: "ls" } })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok":true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const seen: AgentActivityEvent[] = [];
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts({ onActivity: (e) => seen.push(e) }));
    expect(result.status).toBe("ok");
    expect(seen).toEqual([]);
  });

  test("absence of onActivity is a no-op (adapter does not crash)", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.started",
            item: { id: "x", type: "command_execution", command: "ls" },
          })}\n`,
        );
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: '{"ok":true}' },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("ok");
  });
});

describe("createCodexRuntime — timeout", () => {
  test("trips the AbortController and maps to status: timeout", async () => {
    const spawnFn: SpawnFn = (_cmd, _args, options) => {
      const child = makeFakeChild();
      // Forward the abort to the child's close so the adapter's lifecycle wait
      // resolves once the timer fires.
      options.signal?.addEventListener("abort", () => {
        child.emitClose(null);
      });
      // Never emits its own close — the timeout is what ends the run.
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const result = await runtime.run(baseOpts({ timeoutMs: 25 }));
    expect(result.status).toBe("timeout");
  });

  test("a timer firing after a successful close does not clobber the result", async () => {
    const spawnFn: SpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: "ok" },
          })}\n`,
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    // Generous timeout — child closes first; if the timer is buggy it would
    // still flip `timedOut` to true before the function returns.
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000 }));
    expect(result.status).toBe("ok");
    expect(result.output).toBe("ok");
  });
});

describe("createCodexRuntime — external abort", () => {
  test("aborting the caller-supplied signal mid-flight maps to status: aborted", async () => {
    let observedSignal: AbortSignal | undefined;
    const spawnFn: SpawnFn = (_cmd, _args, options) => {
      observedSignal = options.signal;
      const child = makeFakeChild();
      options.signal?.addEventListener("abort", () => {
        child.emitClose(null);
      });
      // Never emits a result — only the external abort ends it.
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const external = new AbortController();
    setTimeout(() => external.abort(), 10);
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000, signal: external.signal }));

    expect(result.status).toBe("aborted");
    expect(result.output).toBe("");
    // The internal signal handed to spawn must itself have flipped to
    // aborted — proves the chain from external -> internal -> child fired.
    expect(observedSignal?.aborted).toBe(true);
  });

  test("entry with an already-aborted signal short-circuits without spawning", async () => {
    let spawnCalled = false;
    const spawnFn: SpawnFn = () => {
      spawnCalled = true;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const external = new AbortController();
    external.abort();
    const result = await runtime.run(baseOpts({ signal: external.signal }));

    expect(result.status).toBe("aborted");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    expect(spawnCalled).toBe(false);
  });

  test("abort fired between addEventListener and the post-registration recheck still resolves as aborted", async () => {
    // TOCTOU regression — see the matching test in runtime.test.ts for
    // the full rationale. The adapter must register the abort listener
    // BEFORE the pre-aborted check and re-check `signal.aborted` after
    // registration so a race-fired abort isn't lost.
    let spawnCalled = false;
    const spawnFn: SpawnFn = () => {
      spawnCalled = true;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    const runtime = createCodexRuntime({ model: "gpt-5-codex", spawnFn });
    const external = new AbortController();
    const sig = external.signal;
    const origAdd = sig.addEventListener.bind(sig);
    sig.addEventListener = ((type: string, listener: EventListener) => {
      if (type === "abort") {
        origAdd(type, listener);
        external.abort();
        return;
      }
      return origAdd(type, listener);
    }) as typeof sig.addEventListener;

    const result = await runtime.run(baseOpts({ signal: sig }));
    expect(result.status).toBe("aborted");
    expect(spawnCalled).toBe(false);
  });
});

describe("createCodexRuntime — default spawn seam", () => {
  test("falls back to node:child_process spawn when no spawnFn is provided", async () => {
    // Point at a binary that won't exist. The default spawn function is what
    // we're exercising — its callers will see the spawn error and the
    // adapter maps it to status: error. (Without this test the const arrow
    // function `defaultSpawn` shows as an uncovered function in bun's report.)
    const runtime = createCodexRuntime({
      model: "gpt-5-codex",
      binary: "/nonexistent/codex-binary-for-test",
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000 }));
    expect(result.status).toBe("error");
  });
});

describe("runtimeFromConfig dispatcher — codex arm", () => {
  test("creates a codex runtime when backend is codex", async () => {
    // Imported dynamically so the dispatcher path is covered by this file
    // alongside the adapter path; runtime-from-config covers the other arms.
    const { runtimeFromConfig } = await import("../../../src/agent-runtime/runtime.js");
    const runtime = runtimeFromConfig({
      version: 1,
      goal: "test",
      testing: { command: "bun test" },
      runtime: {
        backend: "codex",
        model: "gpt-5-codex",
        timeoutMinutes: 5,
        timeBudget: { scout: 1, worker: 3, gatekeeper: 1 },
      },
      safety: { maxCyclesWithoutProgress: 5, maxTokensPerCycle: 100, maxTotalTokens: 1000 },
      retrospect: { windowSize: 20 },
      metrics: {},
    });
    expect(typeof runtime.run).toBe("function");
  });
});
