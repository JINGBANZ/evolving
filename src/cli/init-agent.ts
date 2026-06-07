/**
 * Init-time onboarding agent (spec §11). After the user picks a backend,
 * `evolving init` spawns this agent to turn their rough goal into a crisp,
 * well-scoped goal statement and to inspect the worktree and propose the
 * single command the Gatekeeper should run as the per-cycle test gate.
 *
 * It runs **off-pipeline**, before `.evolving/config.json` and the
 * `.evolving/prompts/` scaffold exist — so it deliberately does *not* go
 * through `runAgent` / `RunAgentBase` (which require a `Config` and the
 * per-role prompt files). Instead it builds a runtime directly from the
 * chosen backend via {@link runtimeForBackend} and drives it once, with a
 * single schema-retry, reusing the same {@link parseOutput} /
 * {@link composeRetryInput} contract the cycle loop uses.
 *
 * **Read-only by construction.** The run is issued with `role: "scout"`,
 * which selects each adapter's read-only sandbox profile (claude-code:
 * Read/Glob/Grep allowed, Edit/Write/Bash denied; codex: `--sandbox=read-only`).
 * The agent only inspects the repo; it never writes the config — the CLI
 * owns that, validating the agent's structured handoff first.
 */

import { composeRetryInput, parseOutput } from "../agent-runtime/run-agent.js";
import { runtimeForBackend } from "../agent-runtime/runtime.js";
import type { AgentRuntime } from "../agent-runtime/types.js";
import {
  type InitAgentOutput,
  initAgentOutput,
  initAgentOutputJsonSchema,
} from "../schema/agent-output.js";
import type { Config } from "../schema/config.js";

/** Wall-clock budget for one init-agent turn. Generous — repo inspection
 * plus a short structured reply, with headroom for a slow first model call. */
const INIT_AGENT_TIMEOUT_MS = 5 * 60_000;

/** The agent's structured handoff to the CLI: a polished goal + a proposed
 * Gatekeeper test command. */
export type InitAgentResult = InitAgentOutput;

export interface RunInitAgentArgs {
  /** The raw goal the user typed at the prompt. */
  rawGoal: string;
  /** The runtime block for the backend the user just selected. */
  runtime: Config["runtime"];
  /** Worktree root the agent inspects (already provisioned + installed). */
  worktreeRoot: string;
  /** Detected setup/install command, passed as a tooling hint (optional). */
  setupCommand?: string;
  /** When the user asks to refine, their adjustment text for this round. */
  feedback?: string;
  /** The previously-proposed goal being refined (paired with `feedback`). */
  previousGoal?: string;
  /**
   * Test seam — inject a fake {@link AgentRuntime} so unit tests exercise the
   * parse/retry path without spawning a real `claude` / `codex` binary.
   * Production omits it; the runtime is built from {@link runtime}.
   */
  agentRuntime?: AgentRuntime;
}

export type RunInitAgentFn = (args: RunInitAgentArgs) => Promise<InitAgentResult>;

/**
 * Raised when the init agent fails to produce a usable result (runtime
 * failure or malformed output that survives the one-shot retry). The CLI
 * maps this to a dedicated `init-agent-failed` exit so the failure reads
 * distinctly from a user input error.
 */
export class InitAgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitAgentError";
  }
}

const SYSTEM_PROMPT_BODY = `# Init onboarding agent

You are helping a user set up "evolving" — a tool that autonomously iterates on this codebase toward a goal in a Scout → Worker → Gatekeeper loop. Your job this turn is to produce two things from the user's rough input:

1. **goal** — a crisp, well-scoped rewrite of what the user wants evolving to work toward. Keep their intent; make it concrete, outcome-oriented, and one to three sentences. Don't invent scope they didn't ask for.
2. **testCommand** — the single shell command the Gatekeeper should run to gate each cycle. Inspect this repository to choose well: read \`package.json\` scripts, a \`Makefile\`, \`pyproject.toml\`/\`pytest.ini\`, \`Cargo.toml\`, \`go.mod\`, lockfiles, and CI config. Prefer the project's own conventional test entrypoint (e.g. \`bun test\`, \`npm test\`, \`pytest\`, \`cargo test\`, \`go test ./...\`). If nothing is detectable, fall back to the most likely command for the ecosystem.

You have read-only tools (Read, Glob, Grep). Use them to ground the test command in what the repo actually has. You cannot edit files; do not try.`;

function buildSystemPrompt(): string {
  return [
    SYSTEM_PROMPT_BODY,
    "## Output schema (JSON Schema — your structured output must validate against this)",
    "",
    "```json",
    JSON.stringify(initAgentOutputJsonSchema, null, 2),
    "```",
    "",
    "Your **final** message must be **only** the JSON object that validates against this schema — no prose, commentary, or Markdown fences around it. Tool calls and reasoning earlier in your turn are fine; it is the last message that must be the bare JSON.",
  ].join("\n");
}

function buildInput(args: RunInitAgentArgs): string {
  const lines: string[] = [];
  lines.push("The user's rough goal:");
  lines.push("");
  lines.push(args.rawGoal);
  if (args.setupCommand && args.setupCommand.length > 0) {
    lines.push("");
    lines.push(`Detected setup/install command (tooling hint): ${args.setupCommand}`);
  }
  if (args.feedback && args.feedback.length > 0) {
    lines.push("");
    lines.push("You previously proposed this goal:");
    lines.push("");
    lines.push(args.previousGoal ?? "");
    lines.push("");
    lines.push("The user wants it adjusted:");
    lines.push("");
    lines.push(args.feedback);
    lines.push("");
    lines.push(
      "Produce a revised goal incorporating that feedback, and re-confirm the test command.",
    );
  }
  lines.push("");
  lines.push("Inspect the repository, then emit the JSON object with `goal` and `testCommand`.");
  return lines.join("\n");
}

/**
 * Production init-agent runner: build the backend runtime, drive it once with
 * a single schema-retry, and return the validated handoff. Throws
 * {@link InitAgentError} on any unrecoverable failure.
 */
export const defaultRunInitAgent: RunInitAgentFn = async (args) => {
  const runtime = args.agentRuntime ?? runtimeForBackend(args.runtime);
  const systemPrompt = buildSystemPrompt();
  const input = buildInput(args);

  const first = await runtime.run({
    systemPrompt,
    input,
    timeoutMs: INIT_AGENT_TIMEOUT_MS,
    workingDir: args.worktreeRoot,
    role: "scout",
  });
  if (first.status !== "ok") {
    throw new InitAgentError(`agent run ${first.status}: ${first.output || "(no output)"}`);
  }
  const firstParse = parseOutput(first.output, initAgentOutput);
  if (firstParse.ok) return firstParse.value;

  // One-shot retry — feed the parse error back, same contract as runAgent.
  const retry = await runtime.run({
    systemPrompt,
    input: composeRetryInput(input, first.output, firstParse.error),
    timeoutMs: INIT_AGENT_TIMEOUT_MS,
    workingDir: args.worktreeRoot,
    role: "scout",
  });
  if (retry.status !== "ok") {
    throw new InitAgentError(
      `agent run ${retry.status} after malformed output (${firstParse.error})`,
    );
  }
  const retryParse = parseOutput(retry.output, initAgentOutput);
  if (retryParse.ok) return retryParse.value;
  throw new InitAgentError(`agent produced invalid output: ${retryParse.error}`);
};
