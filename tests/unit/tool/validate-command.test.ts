import { describe, expect, test } from "bun:test";
import { tokenizeCommand, validateCommand } from "../../../src/tool/validate-command.js";

describe("validateCommand", () => {
  const allow = ["npm test", "npm run lint", "node scripts/lh.mjs"];

  test("accepts an exact-match allowed command", () => {
    expect(validateCommand("npm test", allow)).toEqual({ ok: true });
  });

  test("trims whitespace before matching", () => {
    expect(validateCommand("  npm test  ", allow)).toEqual({ ok: true });
  });

  test("rejects empty/whitespace command", () => {
    const r = validateCommand("   ", allow);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("empty");
  });

  test("rejects command not in allowlist", () => {
    const r = validateCommand("rm -rf /", allow);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("allowlist");
  });

  test.each([
    ["npm test ; rm -rf /", ";"],
    ["npm test && rm /", "&&"],
    ["npm test || rm /", "||"],
    ["npm test | tee log", "|"],
    ["npm test `evil`", "`"],
    ["npm test $(evil)", "$("],
  ])("rejects compound operator in %p", (cmd, op) => {
    const r = validateCommand(cmd, [cmd]); // even when "allowed" verbatim
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(op);
  });

  test("compound rejection wins over allowlist check", () => {
    const r = validateCommand("npm test && rm /", ["npm test && rm /"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("compound");
  });
});

describe("tokenizeCommand", () => {
  test("splits on whitespace", () => {
    expect(tokenizeCommand("npm run lint")).toEqual(["npm", "run", "lint"]);
  });

  test("collapses multiple spaces and tabs", () => {
    expect(tokenizeCommand("npm  run\tlint")).toEqual(["npm", "run", "lint"]);
  });

  test("preserves quoted args with spaces", () => {
    expect(tokenizeCommand('git commit -m "fix: bar"')).toEqual([
      "git",
      "commit",
      "-m",
      "fix: bar",
    ]);
  });

  test("handles single quotes", () => {
    expect(tokenizeCommand("echo 'hello world'")).toEqual(["echo", "hello world"]);
  });

  test("returns empty array for empty input", () => {
    expect(tokenizeCommand("")).toEqual([]);
    expect(tokenizeCommand("   ")).toEqual([]);
  });
});
