/**
 * Real-Claude-Code subprocess smoke test.
 *
 * Skipped by default; runs only when `EVOLVING_E2E=1` is set in the
 * environment. CI does not opt in, so this never burns API credits
 * unintentionally. A developer running locally with valid auth (the
 * Claude Code CLI logged in, or `ANTHROPIC_API_KEY` exported) opts in
 * with `EVOLVING_E2E=1 bun test tests/e2e/runtime/`.
 *
 * What it catches:
 *   - SDK-version drift in `@anthropic-ai/claude-agent-sdk`'s `query()`
 *     option shape or `SDKResultMessage` shape.
 *   - The MCP server registration / tool-allow plumbing actually
 *     reaching the subprocess.
 *   - The token-summation fields existing on `usage`.
 *   - Real-model behavior remaining schema-conformant for a plain
 *     "emit this JSON" prompt.
 *
 * It deliberately stays a single happy-path test — its purpose is the
 * version-drift tripwire, not coverage.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCliRuntime } from "../../../src/agent-runtime/runtime.js";
import { listFiles } from "../../../src/tool/list-files.js";
import { readFile } from "../../../src/tool/read-file.js";
import { searchFiles } from "../../../src/tool/search-files.js";

const enabled = process.env.EVOLVING_E2E === "1";

describe("claude-cli runtime — real subprocess smoke", () => {
  test.skipIf(!enabled)(
    "drives a real Claude Code subprocess and returns the requested JSON",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "evolving-e2e-smoke-"));
      try {
        // A trivial file so the read-only tools have something to discover.
        writeFileSync(join(cwd, "README.md"), "smoke fixture\n");

        const runtime = createClaudeCliRuntime({ allowedDomains: ["api.anthropic.com"] });
        const result = await runtime.run({
          systemPrompt: [
            "You are exercising a smoke test. Ignore your usual planning behavior.",
            "Respond with exactly this JSON literal and nothing else:",
            '{"kind":"idle","learnings":"smoke ok"}',
          ].join("\n"),
          input: "Emit the literal JSON described in your system prompt. No prose, no code fences.",
          tools: [readFile, listFiles, searchFiles],
          timeoutMs: 5 * 60_000, // 5 minutes
          workingDir: cwd,
        });

        expect(result.status).toBe("ok");
        expect(result.tokensUsed).toBeGreaterThan(0);

        // Strip code fences if the model wrapped the JSON despite instructions.
        const cleaned = result.output
          .trim()
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();
        const parsed = JSON.parse(cleaned);
        expect(parsed).toEqual({ kind: "idle", learnings: "smoke ok" });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
    6 * 60_000, // 6-minute hard test cap so a hung run still exits.
  );
});
