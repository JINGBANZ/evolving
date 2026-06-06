import { z } from "zod";

export const testSnapshot = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  coverage: z.number().min(0).max(100),
});
export type TestSnapshot = z.infer<typeof testSnapshot>;

export const diffStats = z.object({
  codeFilesChanged: z.array(z.string()),
  testFilesChanged: z.array(z.string()),
  codeLinesAdded: z.number().int().nonnegative(),
  codeLinesRemoved: z.number().int().nonnegative(),
  testLinesAdded: z.number().int().nonnegative(),
  testLinesRemoved: z.number().int().nonnegative(),
  assertionsAdded: z.number().int().nonnegative(),
  assertionsRemoved: z.number().int().nonnegative(),
  testsDeleted: z.number().int().nonnegative(),
});
export type DiffStats = z.infer<typeof diffStats>;

const scalarEntry = z.object({
  baseline: z.number().nullable(),
  postWork: z.number().nullable(),
  direction: z.enum(["lower", "higher"]).optional(),
  improved: z.boolean().nullable(),
});
export const scalarStats = z.record(z.string(), scalarEntry);
export type ScalarStats = z.infer<typeof scalarStats>;

export const violationSummary = z.object({
  total: z.number().int().nonnegative(),
  topDeniedPaths: z
    .array(
      z.object({
        path: z.string(),
        count: z.number().int().positive(),
        syscallCategory: z.enum(["read", "write", "exec", "network", "other"]),
      }),
    )
    .max(5),
});
export type ViolationSummary = z.infer<typeof violationSummary>;

const tokens = z.object({
  scout: z.number().int().nonnegative(),
  worker: z.number().int().nonnegative(),
  gatekeeper: z.number().int().nonnegative(),
});

/**
 * Per-source confusion notes — one bucket per agent that ran in the
 * cycle. Each agent's `confusions: string[]` is preserved verbatim so
 * the Retrospector can cluster on recurring ambiguity by source. Buckets
 * are optional individually (agents that didn't run, or had nothing to
 * flag) and the field as a whole is omitted from the entry when every
 * bucket would be empty.
 */
const confusionsByPhase = z
  .object({
    scout: z.array(z.string().min(1)).optional(),
    worker: z.array(z.string().min(1)).optional(),
    gatekeeper: z.array(z.string().min(1)).optional(),
  })
  .optional();

const baseFields = {
  cycle: z.number().int().nonnegative(),
  timestamp: z.string().min(1),
  duration_s: z.number().nonnegative(),
  tokens,
  tests: z
    .object({
      baseline: testSnapshot.optional(),
      postWork: testSnapshot.optional(),
    })
    .optional(),
  learnings: z.string().min(1),
  metrics: scalarStats.optional(),
  confusions: confusionsByPhase,
  violations: violationSummary.optional(),
};

export const keepEntry = z
  .object({
    ...baseFields,
    status: z.literal("keep"),
    commit: z.string().min(1),
    task: z.string().min(1),
    description: z.string().min(1),
    diffStats,
  })
  .strict();
export type KeepEntry = z.infer<typeof keepEntry>;

/**
 * The phase of a cycle at which a discard resolved. For a Gatekeeper-path
 * discard this is `gatekeeper`; for a failure-origin discard (formerly a
 * crash) it is wherever the failure surfaced. Always known — every cycle
 * tracks its current phase before it can resolve to a discard.
 */
export const cyclePhase = z.enum([
  "preflight",
  "setup",
  "baseline",
  "scout",
  "worker",
  "test",
  "diff-classifier",
  "gatekeeper",
]);
export type CyclePhase = z.infer<typeof cyclePhase>;

/**
 * Machine-readable discard category. The Retrospector clusters on this rather
 * than parsing the free-form `reason`. `rejected`/`regression` are the
 * Gatekeeper-path codes (a diff was produced and evaluated); the remaining
 * five are failure-origin codes (formerly `crashReason`). See ADR 032.
 */
export const discardCode = z.enum([
  "rejected",
  "regression",
  "stalled",
  "timed_out",
  "token_budget_exhausted",
  "schema_invalid",
  "runtime_error",
]);
export type DiscardCode = z.infer<typeof discardCode>;

/** Codes from a cycle that ran to a Gatekeeper verdict (vs. one that broke first). */
const completedCodes = new Set<DiscardCode>(["rejected", "regression"]);

/**
 * True when a discard `code` denotes a cycle that ran to completion — a
 * Gatekeeper verdict (`rejected`) or the deterministic regression override
 * (`regression`) — rather than one that broke before reaching a verdict (the
 * five fault codes, formerly `crash`). Renderers show the Scout's task for a
 * completed cycle and the phase/code/reason detail for one that broke.
 */
export function isCycleCompleted(code: DiscardCode): boolean {
  return completedCodes.has(code);
}

export const discardEntry = z
  .object({
    ...baseFields,
    status: z.literal("discard"),
    code: discardCode,
    task: z.string().min(1).nullable(),
    reason: z.string().min(1),
    phase: cyclePhase,
    diffStats: diffStats.optional(),
  })
  .strict();
export type DiscardEntry = z.infer<typeof discardEntry>;

export const idleEntry = z
  .object({
    ...baseFields,
    status: z.literal("idle"),
  })
  .strict();
export type IdleEntry = z.infer<typeof idleEntry>;

export const cycleEntry = z.discriminatedUnion("status", [keepEntry, discardEntry, idleEntry]);
export type CycleEntry = z.infer<typeof cycleEntry>;

export const cycleEntryJsonSchema = z.toJSONSchema(cycleEntry);
