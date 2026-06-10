import { z } from "zod";

/**
 * Optional notes from an agent about parts of its input/task that were
 * genuinely ambiguous. Collected per-agent by the orchestrator and
 * preserved on the cycle log entry so the Retrospector can cluster on
 * recurring ambiguity (a Symphony "Workpad" lesson — confusion is
 * useful signal that today gets thrown away).
 *
 * Each entry is one short sentence. Empty arrays and the field itself
 * are interchangeable — agents that have nothing to flag should omit
 * the field rather than emit `[]`. The orchestrator collapses both
 * shapes when assembling the log entry.
 */
const confusions = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Optional. Short notes (one sentence each) about genuinely ambiguous input that shaped this output; the Retrospector clusters them across cycles. Omit the field entirely when nothing was unclear — do not emit an empty array.",
  );

const scoutTaskOutput = z.object({
  kind: z.literal("task"),
  what: z.string().min(1).describe("Concise task title."),
  why: z
    .string()
    .min(1)
    .describe("Why this is the highest-leverage task right now, given the project goal."),
  where: z.array(z.string().min(1)).describe("Files or areas the Worker should touch."),
  successCriteria: z
    .string()
    .min(1)
    .describe(
      "Binary, testable, one sentence ≤12 words — pass/fail when read back. The Gatekeeper evaluates against this string verbatim.",
    ),
  scopeJustification: z
    .string()
    .min(1)
    .describe("One sentence: why this task fits a single Worker session."),
  confusions,
});

const scoutIdleOutput = z.object({
  kind: z.literal("idle"),
  learnings: z
    .string()
    .min(1)
    .describe("One sentence for the next Scout explaining why no task surfaced this cycle."),
  confusions,
});

export const scoutOutput = z.discriminatedUnion("kind", [scoutTaskOutput, scoutIdleOutput]);
export type ScoutOutput = z.infer<typeof scoutOutput>;
export type ScoutTaskOutput = z.infer<typeof scoutTaskOutput>;
export type ScoutIdleOutput = z.infer<typeof scoutIdleOutput>;

export const workerOutput = z.object({
  commitHash: z.string().min(1).describe("The single git commit you created this phase."),
  notes: z
    .string()
    .describe(
      "Short factual record of what you did — the Gatekeeper reads this when the diff classifier flags something. Note which path you chose if there were several; justify any test edits.",
    ),
  confusions,
});
export type WorkerOutput = z.infer<typeof workerOutput>;

export const gatekeeperOutput = z.object({
  status: z.enum(["keep", "discard"]).describe("keep to land the commit, discard to drop it."),
  reason: z
    .string()
    .min(1)
    .describe(
      'Justification for the verdict. Use "non-binary success criterion: <why>" when the criterion fails stage 1, and "test-weakening with feature change" for silent assertion deletion.',
    ),
  simplification: z
    .boolean()
    .describe("true when the change reduces complexity without regressing functionality."),
  learnings: z
    .string()
    .min(1)
    .describe(
      "One to two sentences for the next Scout. On keep: what worked and where else it might apply. On discard: what failed and what a different approach looks like.",
    ),
  confusions,
});
export type GatekeeperOutput = z.infer<typeof gatekeeperOutput>;

/**
 * Off-pipeline PR-writer output. Consumed by `evolving pr` (see spec §13):
 * the orchestrator hands the agent the project goal, the commit list, and
 * a diff summary; the agent returns a structured `{title, body}` pair the
 * CLI then forwards to `gh pr create`.
 *
 * `title` is capped at 140 chars so it fits comfortably in GitHub's UI
 * without truncation (their hard limit is 256, but ~140 is a healthier
 * one-liner ceiling). `body` is Markdown; the agent is responsible for
 * shape (summary paragraph + Commits list + Test plan).
 */
export const prWriterOutput = z.object({
  title: z
    .string()
    .min(1)
    .max(140)
    .describe(
      "One line, ≤140 chars, imperative mood; a Conventional-Commits prefix (feat/fix/refactor/…) is preferred when the change fits one.",
    ),
  // 65_535 matches GitHub's PR-body rendering cap; the schema is the last
  // line of defence before the body is forwarded to `gh pr create`, so
  // bound it here rather than letting a misbehaving agent push an arbitrary
  // payload.
  body: z
    .string()
    .min(1)
    .max(65_535)
    .describe(
      "Markdown: a one-paragraph summary, then `## Commits` (one bullet per commit), then `## Test plan` (a short reviewer checklist).",
    ),
});
export type PrWriterOutput = z.infer<typeof prWriterOutput>;

/**
 * Off-pipeline init-agent output. Consumed by `evolving init` (see spec §11):
 * the agent turns the user's rough goal into a crisp, well-scoped goal
 * statement and inspects the worktree to propose the single command the
 * Gatekeeper should run as the per-cycle test gate. The CLI confirms the
 * test command with the user and writes both into `.evolving/config.json`
 * via `buildConfig` — the agent never writes the config file itself.
 */
export const initAgentOutput = z.object({
  goal: z
    .string()
    .min(1)
    .describe(
      "A crisp, well-scoped rewrite of the user's goal — what evolving should iterate the codebase toward. One to three sentences; concrete and outcome-oriented.",
    ),
  testCommand: z
    .string()
    .min(1)
    .describe(
      "The single shell command the Gatekeeper should run to gate each cycle (e.g. `bun test`, `npm test`, `pytest`), inferred from the repository's tooling.",
    ),
});
export type InitAgentOutput = z.infer<typeof initAgentOutput>;

export const retrospectorOutput = z.object({
  windowSize: z.number().int().nonnegative().describe("Number of cycles analyzed."),
  patterns: z
    .array(
      z.object({
        description: z.string().min(1).describe("The recurring pattern you observed."),
        cycles: z
          .array(z.number().int().nonnegative())
          .describe("Cycle numbers cited as evidence for this pattern."),
      }),
    )
    .describe("Clusters of related discards or idles across the analyzed window."),
  suggestions: z
    .array(
      z.object({
        promptFile: z
          .enum(["scout", "worker", "gatekeeper"])
          .describe("Which in-pipeline prompt file the edit targets."),
        diff: z.string().describe("A unified diff against the current contents of that file."),
        rationale: z
          .string()
          .min(1)
          .describe("One line tying the edit to the cited cycle numbers."),
      }),
    )
    .describe("Targeted, surgical prompt edits — one per pattern. No wholesale rewrites."),
});
export type RetrospectorOutput = z.infer<typeof retrospectorOutput>;

export const scoutOutputJsonSchema = z.toJSONSchema(scoutOutput);
export const workerOutputJsonSchema = z.toJSONSchema(workerOutput);
export const gatekeeperOutputJsonSchema = z.toJSONSchema(gatekeeperOutput);
export const retrospectorOutputJsonSchema = z.toJSONSchema(retrospectorOutput);
export const prWriterOutputJsonSchema = z.toJSONSchema(prWriterOutput);
export const initAgentOutputJsonSchema = z.toJSONSchema(initAgentOutput);
