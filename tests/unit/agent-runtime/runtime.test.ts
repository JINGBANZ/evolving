import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRunOptions,
  type ClaudeCodeSpawnFn,
  createClaudeCodeRuntime,
} from "../../../src/agent-runtime/runtime.js";

// Minimal fake of the slice of ChildProcess the adapter uses: stdout, stderr,
// and stdin streams plus the parent `once('close', code)` / `once('error', err)`
// lifecycle. Mirrors `runtime-codex.test.ts`'s fake.
interface FakeChild {
  stdout: EventEmitter & { setEncoding: (e: string) => void };
  stderr: EventEmitter & { setEncoding: (e: string) => void };
  stdin: { write: (chunk: string) => boolean; end: () => void; written: string[] };
  emitClose: (code: number | null) => void;
  emitError: (err: Error) => void;
  once: (event: string, handler: (arg: unknown) => void) => FakeChild;
  on: (event: string, handler: (arg: unknown) => void) => FakeChild;
}

function makeFakeChild(): FakeChild {
  const events = new EventEmitter();
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const written: string[] = [];
  const stdin = {
    write: (chunk: string) => {
      written.push(chunk);
      return true;
    },
    end: () => {},
    written,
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

interface UsageTokens {
  input?: number;
  output?: number;
  cacheCreate?: number;
  cacheRead?: number;
}

function makeUsage(t: UsageTokens) {
  return {
    input_tokens: t.input ?? 0,
    output_tokens: t.output ?? 0,
    cache_creation_input_tokens: t.cacheCreate ?? 0,
    cache_read_input_tokens: t.cacheRead ?? 0,
  };
}

function systemInitLine(cwd = "/tmp/x"): string {
  return `${JSON.stringify({ type: "system", subtype: "init", session_id: "s", cwd })}\n`;
}

function resultLine(text: string, tokens: UsageTokens = { input: 5, output: 7 }): string {
  return `${JSON.stringify({
    type: "result",
    subtype: "success",
    result: text,
    usage: makeUsage(tokens),
  })}\n`;
}

function errorResultLine(tokens: UsageTokens = { input: 1, output: 2 }): string {
  return `${JSON.stringify({
    type: "result",
    subtype: "error",
    usage: makeUsage(tokens),
  })}\n`;
}

const baseOpts = (overrides: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  role: "worker",
  systemPrompt: "you are an agent",
  input: "do the thing",
  timeoutMs: 5_000,
  workingDir: "/tmp/x",
  ...overrides,
});

describe("createClaudeCodeRuntime — argv assembly", () => {
  test("passes -p, stream-json formats, role-derived settings, and system prompt", async () => {
    let captured: { command: string; args: readonly string[]; cwd: string } | null = null;
    const spawnFn: ClaudeCodeSpawnFn = (command, args, options) => {
      captured = { command, args, cwd: options.cwd };
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine("/tmp/x"));
        child.stdout.emit("data", resultLine("answer"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };

    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    await runtime.run(baseOpts({ workingDir: "/tmp/x", systemPrompt: "you are an agent" }));

    if (!captured) throw new Error("expected one spawn");
    const c = captured as { command: string; args: readonly string[]; cwd: string };
    expect(c.command).toBe("claude");
    expect(c.cwd).toBe("/tmp/x");
    expect(c.args).toContain("-p");
    expect(c.args).toContain("--output-format=stream-json");
    expect(c.args).toContain("--input-format=stream-json");

    const settingsIdx = c.args.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const settingsRaw = c.args[settingsIdx + 1];
    expect(typeof settingsRaw).toBe("string");
    const settings = JSON.parse(settingsRaw as string) as Record<string, unknown>;
    const sandbox = settings.sandbox as Record<string, unknown>;
    expect(sandbox.enabled).toBe(true);
    expect(sandbox.failIfUnavailable).toBe(true);
    const fs = sandbox.filesystem as Record<string, unknown>;
    // Worker role: writes are allowed within the worktree.
    expect(fs.allowWrite).toEqual(["/tmp/x"]);

    const sysIdx = c.args.indexOf("--system-prompt");
    expect(sysIdx).toBeGreaterThanOrEqual(0);
    expect(c.args[sysIdx + 1]).toBe("you are an agent");
  });

  test("scout/gatekeeper roles produce read-only settings (allowWrite: [], deny Edit/Write/Bash)", async () => {
    for (const role of ["scout", "gatekeeper"] as const) {
      let captured: readonly string[] = [];
      const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
        captured = args;
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", systemInitLine());
          child.stdout.emit("data", resultLine("ok"));
          child.emitClose(0);
        });
        return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
      };
      const runtime = createClaudeCodeRuntime({
        spawnFn,
        allowedDomains: ["api.anthropic.com"],
      });
      await runtime.run(baseOpts({ role }));

      const settingsIdx = captured.indexOf("--settings");
      const settings = JSON.parse(captured[settingsIdx + 1] as string) as Record<string, unknown>;
      const sandbox = settings.sandbox as Record<string, unknown>;
      const fs = sandbox.filesystem as Record<string, unknown>;
      expect(fs.allowWrite).toEqual([]);
      const permissions = settings.permissions as Record<string, unknown>;
      expect(permissions.deny).toContain("Edit(*)");
      expect(permissions.deny).toContain("Write(*)");
      expect(permissions.deny).toContain("Bash(*)");
    }
  });

  test("worker role allows Edit/Write/Bash in permissions.allow", async () => {
    let captured: readonly string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
      captured = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("ok"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    await runtime.run(baseOpts({ role: "worker" }));

    const settingsIdx = captured.indexOf("--settings");
    const settings = JSON.parse(captured[settingsIdx + 1] as string) as Record<string, unknown>;
    const permissions = settings.permissions as Record<string, unknown>;
    expect(permissions.allow).toContain("Edit(*)");
    expect(permissions.allow).toContain("Write(*)");
    expect(permissions.allow).toContain("Bash(*)");
  });

  test("writes the user input as a stream-json user message on stdin", async () => {
    let stdinWrites: string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      stdinWrites = child.stdin.written;
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("ok"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    await runtime.run(baseOpts({ input: "hello agent" }));

    expect(stdinWrites).toHaveLength(1);
    const written = stdinWrites[0];
    if (!written) throw new Error("expected one stdin write");
    expect(written.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(written.trim());
    expect(parsed.type).toBe("user");
    expect(parsed.message.role).toBe("user");
    expect(parsed.message.content).toBe("hello agent");
  });

  test("stages per-phase skills and exposes them via --add-dir", async () => {
    // Claude Code scans an added dir's `.claude/skills/`; the adapter stages
    // the phase's skills into a temp dir and points `--add-dir` at it.
    // Verified surfaced to the model in headless `-p` against v2.1.170.
    const skillsDir = mkdtempSync(join(tmpdir(), "evolving-claude-skills-"));
    mkdirSync(join(skillsDir, "alpha"), { recursive: true });
    writeFileSync(join(skillsDir, "alpha", "SKILL.md"), "# alpha\n");
    mkdirSync(join(skillsDir, "bare"), { recursive: true }); // no SKILL.md → skipped
    try {
      const cap: { args: readonly string[]; stagedSkills: string[] | null } = {
        args: [],
        stagedSkills: null,
      };
      const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
        cap.args = args;
        const addIdx = args.indexOf("--add-dir");
        if (addIdx >= 0) {
          // Read the staged dir before the adapter's teardown cleans it up.
          cap.stagedSkills = readdirSync(join(args[addIdx + 1] as string, ".claude", "skills"));
        }
        const child = makeFakeChild();
        queueMicrotask(() => {
          child.stdout.emit("data", systemInitLine());
          child.stdout.emit("data", resultLine("ok"));
          child.emitClose(0);
        });
        return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
      };
      const runtime = createClaudeCodeRuntime({ spawnFn, allowedDomains: ["api.anthropic.com"] });
      await runtime.run(baseOpts({ role: "worker", skillsDir }));

      const addIdx = cap.args.indexOf("--add-dir");
      expect(addIdx).toBeGreaterThanOrEqual(0);
      expect(cap.args[addIdx + 1]).not.toBe(skillsDir); // a fresh temp dir
      expect(cap.stagedSkills?.sort()).toEqual(["alpha"]); // `bare` (no SKILL.md) skipped
    } finally {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  test("no skillsDir → no --add-dir flag", async () => {
    let captured: readonly string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
      captured = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("ok"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({ spawnFn, allowedDomains: ["api.anthropic.com"] });
    await runtime.run(baseOpts({ role: "worker" }));
    expect(captured).not.toContain("--add-dir");
  });

  test("honors a custom binary path", async () => {
    let capturedCmd = "";
    const spawnFn: ClaudeCodeSpawnFn = (cmd) => {
      capturedCmd = cmd;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("ok"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      binary: "/usr/local/bin/claude",
      allowedDomains: ["api.anthropic.com"],
    });
    await runtime.run(baseOpts());
    expect(capturedCmd).toBe("/usr/local/bin/claude");
  });

  test("throws when role is missing — production callers must always set it", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const opts = baseOpts();
    delete (opts as Partial<AgentRunOptions>).role;
    await expect(runtime.run(opts)).rejects.toThrow(/requires AgentRunOptions\.role/);
  });
});

describe("createClaudeCodeRuntime — output extraction", () => {
  test("ok status returns the result string + summed token usage (cache-aware)", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit(
          "data",
          resultLine("the answer", { input: 100, output: 50, cacheCreate: 200, cacheRead: 80 }),
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("ok");
    expect(result.output).toBe("the answer");
    expect(result.tokensUsed).toBe(430);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("error result subtype maps to status: error with diagnostic output", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", errorResultLine());
        child.stderr.emit("data", "tail of stderr line\n");
        child.emitClose(1);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("claude exited 1");
    expect(result.output).toContain("tail of stderr line");
    expect(result.tokensUsed).toBe(3);
  });

  test("missing result message maps to status: error with empty output", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());

    expect(result.status).toBe("error");
    expect(result.output).toContain("claude exited 0");
    expect(result.output).toContain("missing");
    expect(result.tokensUsed).toBe(0);
  });

  test("sandbox-violation events are surfaced in the error diagnostic", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "system",
            subtype: "sandbox_violation",
            tool: "Bash",
            message: "blocked write outside worktree",
          })}\n`,
        );
        child.emitClose(2);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
    expect(result.output).toContain("Bash: blocked write outside worktree");
  });

  test("residue line without trailing newline is parsed on close", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        // Trailing line has no newline — must still be parsed in the residue path.
        child.stdout.emit(
          "data",
          JSON.stringify({
            type: "result",
            subtype: "success",
            result: "final",
            usage: makeUsage({ input: 1, output: 1 }),
          }),
        );
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("ok");
    expect(result.output).toBe("final");
  });

  test("malformed lines on stdout are tolerated", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", "not json at all\n");
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("survived garbage"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("ok");
    expect(result.output).toBe("survived garbage");
  });

  test("emit('error') on the child surfaces as status: error", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emitError(new Error("ENOENT: claude not on PATH")));
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
  });

  test("a synchronous spawn() throw maps to status: error", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      throw new Error("spawn ENOENT: claude");
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("error");
    expect(result.output).toContain("spawn ENOENT");
  });
});

describe("createClaudeCodeRuntime — timeout", () => {
  test("trips the AbortController and maps to status: timeout", async () => {
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, _args, options) => {
      const child = makeFakeChild();
      // Forward the abort to the child's close so the adapter's lifecycle wait
      // resolves once the timer fires.
      options.signal?.addEventListener("abort", () => {
        child.emitClose(null);
      });
      // Never emits its own close — the timeout is what ends the run.
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 25 }));
    expect(result.status).toBe("timeout");
    expect(result.output).toBe("");
  });

  test("a timer firing after a successful close does not clobber the result", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit("data", resultLine("ok"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000 }));
    expect(result.status).toBe("ok");
    expect(result.output).toBe("ok");
  });
});

describe("createClaudeCodeRuntime — external abort", () => {
  test("aborting the caller-supplied signal mid-flight maps to status: aborted", async () => {
    let observedSignal: AbortSignal | undefined;
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, _args, options) => {
      observedSignal = options.signal;
      const child = makeFakeChild();
      // Adapter's internal abortController is what `options.signal` points
      // at; chaining the external signal to it should propagate here.
      options.signal?.addEventListener("abort", () => {
        child.emitClose(null);
      });
      // System-init only — then we wait for the external abort to end it.
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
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
    const spawnFn: ClaudeCodeSpawnFn = () => {
      spawnCalled = true;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const external = new AbortController();
    external.abort();
    const result = await runtime.run(baseOpts({ signal: external.signal }));

    expect(result.status).toBe("aborted");
    expect(result.output).toBe("");
    expect(result.tokensUsed).toBe(0);
    expect(spawnCalled).toBe(false);
  });

  test("abort fired between addEventListener and the post-registration recheck still resolves as aborted", async () => {
    // TOCTOU regression: previously, the entry-point `signal.aborted` check
    // ran BEFORE `addEventListener`. An abort fired in that window was lost
    // — the listener never installed, the child ran to completion, and the
    // status returned as `ok` / `timeout` / `stalled`. The fix registers
    // the listener first and re-checks `signal.aborted` after registration,
    // closing the window. Simulate that race by aborting from within the
    // signal's own `addEventListener` override — guaranteed to fire after
    // registration but before the recheck reads `signal.aborted`.
    let spawnCalled = false;
    const spawnFn: ClaudeCodeSpawnFn = () => {
      spawnCalled = true;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const external = new AbortController();
    const sig = external.signal;
    const origAdd = sig.addEventListener.bind(sig);
    sig.addEventListener = ((type: string, listener: EventListener) => {
      if (type === "abort") {
        // Install the listener, then immediately abort — the recheck after
        // registration must see this and short-circuit.
        origAdd(type, listener);
        external.abort();
        return;
      }
      return origAdd(type, listener);
    }) as typeof sig.addEventListener;

    const result = await runtime.run(baseOpts({ signal: sig }));
    expect(result.status).toBe("aborted");
    // The post-registration recheck short-circuits before spawn, so the
    // child never starts.
    expect(spawnCalled).toBe(false);
  });
});

describe("createClaudeCodeRuntime — stall detection", () => {
  test("event-stream inactivity past stallTimeoutMs maps to status: stalled", async () => {
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, _args, options) => {
      const child = makeFakeChild();
      // One system-init event then idle. The stall checker should fire.
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
      });
      options.signal?.addEventListener("abort", () => {
        child.emitClose(null);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    // stallTimeoutMs=40 < timeoutMs=2000 — the stall checker fires first.
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
      stallTimeoutMs: 40,
    });
    const start = Date.now();
    const result = await runtime.run(baseOpts({ timeoutMs: 2_000 }));
    const elapsed = Date.now() - start;

    expect(result.status).toBe("stalled");
    expect(result.output).toBe("");
    // Caught well before the wall-clock timer would have fired.
    expect(elapsed).toBeLessThan(1_000);
  });

  test("a stream that keeps emitting events does not trip the stall checker", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      // Six heartbeat init events at 15ms intervals (~90ms total) under a
      // 50ms stall threshold, then a result. No gap exceeds the threshold.
      (async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => setTimeout(r, 15));
          child.stdout.emit("data", systemInitLine());
        }
        child.stdout.emit("data", resultLine("answer"));
        child.emitClose(0);
      })();
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
      stallTimeoutMs: 50,
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 2_000 }));
    expect(result.status).toBe("ok");
    expect(result.output).toBe("answer");
  });

  test("unparsed-but-non-empty stdout lines reset the stall timer", async () => {
    // Regression: parseClaudeStreamLine drops `assistant`-messages whose only
    // content is a `tool_use` block and `user`-messages carrying `tool_result`s.
    // The adapter must still treat those lines as proof of life — otherwise an
    // agent in a pure tool-use loop trips the inactivity timer despite stdout
    // being active. Six tool_use heartbeats under a 50ms threshold then a result.
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      (async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => setTimeout(r, 15));
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              type: "assistant",
              message: {
                content: [
                  { type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "ls" } },
                ],
              },
            })}\n`,
          );
        }
        child.stdout.emit("data", resultLine("answer"));
        child.emitClose(0);
      })();
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
      stallTimeoutMs: 50,
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 2_000 }));
    expect(result.status).toBe("ok");
    expect(result.output).toBe("answer");
  });
});

describe("createClaudeCodeRuntime — activity streaming", () => {
  test("emits assistant-text and tool-use events through onActivity", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "assistant",
            message: {
              content: [
                { type: "text", text: "I'll run the gate." },
                {
                  type: "tool_use",
                  id: "toolu_1",
                  name: "Bash",
                  input: { command: "bun run gate" },
                },
              ],
            },
          })}\n`,
        );
        child.stdout.emit("data", resultLine("done"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const seen: Array<{ kind: string; tool?: string; text?: string }> = [];
    const result = await runtime.run(
      baseOpts({
        onActivity: (e) => {
          seen.push(
            e.kind === "assistant-text"
              ? { kind: e.kind, text: e.text }
              : { kind: e.kind, tool: e.tool },
          );
        },
      }),
    );
    expect(result.status).toBe("ok");
    expect(seen).toEqual([
      { kind: "assistant-text", text: "I'll run the gate." },
      { kind: "tool-use", tool: "Bash" },
    ]);
  });

  test("system-init, system-violation, and result events stay off the activity channel", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "system",
            subtype: "sandbox_violation",
            tool: "Bash",
            message: "blocked",
          })}\n`,
        );
        child.stdout.emit("data", resultLine("done"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const seen: string[] = [];
    await runtime.run(baseOpts({ onActivity: (e) => seen.push(e.kind) }));
    expect(seen).toEqual([]);
  });

  test("absence of onActivity is a no-op (adapter does not crash)", async () => {
    const spawnFn: ClaudeCodeSpawnFn = () => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine());
        child.stdout.emit(
          "data",
          `${JSON.stringify({
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id: "x", name: "Read", input: { file_path: "/a" } }],
            },
          })}\n`,
        );
        child.stdout.emit("data", resultLine("done"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts());
    expect(result.status).toBe("ok");
  });
});

describe("createClaudeCodeRuntime — retrospector role + logPath", () => {
  test("retrospector run threads logPath into sandbox.filesystem.allowRead", async () => {
    let captured: readonly string[] = [];
    const spawnFn: ClaudeCodeSpawnFn = (_cmd, args) => {
      captured = args;
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", systemInitLine("/tmp/wt"));
        child.stdout.emit("data", resultLine("retro out"));
        child.emitClose(0);
      });
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(
      baseOpts({
        role: "retrospector",
        workingDir: "/tmp/wt",
        logPath: "/tmp/wt/.evolving/runs/abc/log.jsonl",
      }),
    );
    expect(result.status).toBe("ok");
    expect(result.output).toBe("retro out");

    const settingsIdx = captured.indexOf("--settings");
    const settings = JSON.parse(captured[settingsIdx + 1] as string) as Record<string, unknown>;
    const sandbox = settings.sandbox as Record<string, unknown>;
    const fs = sandbox.filesystem as Record<string, unknown>;
    expect(fs.allowRead).toEqual(["/tmp/wt", "/tmp/wt/.evolving/runs/abc/log.jsonl"]);
    expect(fs.allowWrite).toEqual([]);
    const permissions = settings.permissions as Record<string, unknown>;
    expect(permissions.deny).toContain("Bash(*)");
  });

  test("retrospector run with missing logPath maps to status: error (not unhandled rejection)", async () => {
    let spawnCalled = false;
    const spawnFn: ClaudeCodeSpawnFn = () => {
      spawnCalled = true;
      const child = makeFakeChild();
      queueMicrotask(() => child.emitClose(0));
      return child as unknown as ReturnType<ClaudeCodeSpawnFn>;
    };
    const runtime = createClaudeCodeRuntime({
      spawnFn,
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts({ role: "retrospector", workingDir: "/tmp/wt" }));
    // The settings builder threw before spawn; the adapter mapped it to error.
    expect(result.status).toBe("error");
    expect(result.output).toContain("logPath");
    expect(result.tokensUsed).toBe(0);
    expect(spawnCalled).toBe(false);
  });
});

describe("createClaudeCodeRuntime — default spawn seam", () => {
  test("falls back to node:child_process spawn when no spawnFn is provided", async () => {
    // Point at a binary that won't exist. The default spawn function is what
    // we're exercising — the adapter maps the ENOENT error to status: error.
    const runtime = createClaudeCodeRuntime({
      binary: "/nonexistent/claude-binary-for-test",
      allowedDomains: ["api.anthropic.com"],
    });
    const result = await runtime.run(baseOpts({ timeoutMs: 5_000 }));
    expect(result.status).toBe("error");
  });
});
