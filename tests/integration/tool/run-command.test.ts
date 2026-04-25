import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunCommand } from "../../../src/tool/run-command.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-runcmd-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("runCommand tool (factory)", () => {
  test("runs an allowlisted command and reports exit 0", async () => {
    await withTempDir(async (cwd) => {
      const tool = createRunCommand({ allowedCommands: ["node -e 'console.log(\"ok\")'"] });
      const r = await tool.execute({ command: "node -e 'console.log(\"ok\")'" }, { cwd });
      expect(r.isError).toBe(false);
      expect(r.data).toContain("exit code: 0");
      expect(r.data).toContain("ok");
    });
  });

  test("rejects compound operators before spawning", async () => {
    await withTempDir(async (cwd) => {
      const tool = createRunCommand({ allowedCommands: ["echo hi"] });
      const r = await tool.execute({ command: "echo hi && rm /" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("compound");
    });
  });

  test("rejects commands not in the allowlist", async () => {
    await withTempDir(async (cwd) => {
      const tool = createRunCommand({ allowedCommands: ["echo hi"] });
      const r = await tool.execute({ command: "rm -rf /" }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("allowlist");
    });
  });

  test("isError true when the command exits non-zero", async () => {
    await withTempDir(async (cwd) => {
      const cmd = "node -e 'process.exit(2)'";
      const tool = createRunCommand({ allowedCommands: [cmd] });
      const r = await tool.execute({ command: cmd }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("exit code: 2");
    });
  });

  test("times out and reports it", async () => {
    await withTempDir(async (cwd) => {
      const cmd = "node -e 'setInterval(()=>{}, 1000)'";
      const tool = createRunCommand({ allowedCommands: [cmd], timeoutMs: 100 });
      const r = await tool.execute({ command: cmd }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("timed out after 100ms");
    });
  });

  test("merges stdout and stderr into a single output", async () => {
    await withTempDir(async (cwd) => {
      // Use a script file rather than `node -e '…'`: the validator rejects any
      // command containing `;`, `&&`, `||`, `|`, `` ` ``, or `$(` — even inside
      // quotes — so a multi-statement `-e` snippet is unrunnable through this
      // tool by design.
      const { writeFileSync } = await import("node:fs");
      writeFileSync(
        join(cwd, "io.js"),
        'process.stdout.write("OUT")\nprocess.stderr.write("ERR")\n',
      );
      const cmd = "node io.js";
      const tool = createRunCommand({ allowedCommands: [cmd] });
      const r = await tool.execute({ command: cmd }, { cwd });
      expect(r.data).toContain("OUT");
      expect(r.data).toContain("ERR");
    });
  });

  test("truncates very long output and points at a temp file", async () => {
    await withTempDir(async (cwd) => {
      const cmd = "node -e 'process.stdout.write(\"x\".repeat(50000))'";
      const tool = createRunCommand({
        allowedCommands: [cmd],
        maxOutputChars: 100,
      });
      const r = await tool.execute({ command: cmd }, { cwd });
      expect(r.data).toContain("lines truncated — full output at");
    });
  });

  test("reports spawn error when program is not found", async () => {
    await withTempDir(async (cwd) => {
      const cmd = "evolving-nonexistent-program-xyz";
      const tool = createRunCommand({ allowedCommands: [cmd] });
      const r = await tool.execute({ command: cmd }, { cwd });
      expect(r.isError).toBe(true);
      expect(r.data).toContain("spawn error");
    });
  });
});
