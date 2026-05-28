import { describe, expect, test } from "bun:test";
import type { ChildProcess, spawn } from "node:child_process";
import { makeDefaultSpawn, StdoutLineBuffer } from "../../../src/agent-runtime/adapters/spawn.js";

describe("makeDefaultSpawn", () => {
  test("spawns the child detached so a terminal SIGINT to evolving's group does not reach it", () => {
    const calls: Array<{
      command: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const fakeSpawn = ((command: string, args: readonly string[], options: object) => {
      calls.push({ command, args, options: options as Record<string, unknown> });
      return {} as ChildProcess;
    }) as unknown as typeof spawn;

    const spawnFn = makeDefaultSpawn(fakeSpawn);
    const ac = new AbortController();
    spawnFn("claude", ["-p"], { cwd: "/tmp/x", signal: ac.signal });

    expect(calls).toHaveLength(1);
    // Command + args pass through unchanged (args are spread into a fresh array).
    expect(calls[0]?.command).toBe("claude");
    expect(calls[0]?.args).toEqual(["-p"]);
    // The whole point of Option A: a new process group, so the terminal's
    // Ctrl+C (delivered to evolving's foreground group) never reaches the agent.
    expect(calls[0]?.options.detached).toBe(true);
    // cwd and the abort signal must still be forwarded so teardown works.
    expect(calls[0]?.options.cwd).toBe("/tmp/x");
    expect(calls[0]?.options.signal).toBe(ac.signal);
  });
});

describe("StdoutLineBuffer", () => {
  test("splits a chunk into complete lines, retaining the trailing partial", () => {
    const buf = new StdoutLineBuffer();
    expect(buf.push("a\nb\nc")).toEqual(["a", "b"]);
    // "c" has no newline yet, so it stays buffered until flush.
    expect(buf.flush()).toBe("c");
  });

  test("joins a line split across chunk boundaries", () => {
    const buf = new StdoutLineBuffer();
    expect(buf.push("hel")).toEqual([]);
    expect(buf.push("lo\nworld\n")).toEqual(["hello", "world"]);
    expect(buf.flush()).toBeNull();
  });

  test("returns no lines for a chunk without a newline", () => {
    const buf = new StdoutLineBuffer();
    expect(buf.push("partial")).toEqual([]);
  });

  test("flush returns null when nothing is buffered or after a clean newline", () => {
    const buf = new StdoutLineBuffer();
    expect(buf.flush()).toBeNull();
    buf.push("done\n");
    expect(buf.flush()).toBeNull();
  });

  test("flush clears the residue after returning it", () => {
    const buf = new StdoutLineBuffer();
    buf.push("tail");
    expect(buf.flush()).toBe("tail");
    expect(buf.flush()).toBeNull();
  });

  test("preserves empty lines between newlines", () => {
    const buf = new StdoutLineBuffer();
    expect(buf.push("a\n\nb\n")).toEqual(["a", "", "b"]);
  });
});
