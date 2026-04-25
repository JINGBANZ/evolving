import { z } from "zod";

const scoutTaskOutput = z.object({
  kind: z.literal("task"),
  what: z.string().min(1),
  why: z.string().min(1),
  where: z.array(z.string().min(1)),
  successCriteria: z.string().min(1),
  scopeJustification: z.string().min(1),
  generalizable: z.literal(true),
});

const scoutIdleOutput = z.object({
  kind: z.literal("idle"),
  learnings: z.string().min(1),
});

export const scoutOutput = z.discriminatedUnion("kind", [scoutTaskOutput, scoutIdleOutput]);
export type ScoutOutput = z.infer<typeof scoutOutput>;
export type ScoutTaskOutput = z.infer<typeof scoutTaskOutput>;
export type ScoutIdleOutput = z.infer<typeof scoutIdleOutput>;

export const workerOutput = z.object({
  commitHash: z.string().min(1),
  notes: z.string(),
});
export type WorkerOutput = z.infer<typeof workerOutput>;

export const gatekeeperOutput = z.object({
  status: z.enum(["keep", "discard"]),
  reason: z.string().min(1),
  simplification: z.boolean(),
  learnings: z.string().min(1),
});
export type GatekeeperOutput = z.infer<typeof gatekeeperOutput>;

export const retrospectorOutput = z.object({
  windowSize: z.number().int().nonnegative(),
  patterns: z.array(
    z.object({
      description: z.string().min(1),
      cycles: z.array(z.number().int().nonnegative()),
    }),
  ),
  suggestions: z.array(
    z.object({
      promptFile: z.enum(["scout", "worker", "gatekeeper"]),
      diff: z.string(),
      rationale: z.string().min(1),
    }),
  ),
});
export type RetrospectorOutput = z.infer<typeof retrospectorOutput>;

export const scoutOutputJsonSchema = z.toJSONSchema(scoutOutput);
export const workerOutputJsonSchema = z.toJSONSchema(workerOutput);
export const gatekeeperOutputJsonSchema = z.toJSONSchema(gatekeeperOutput);
export const retrospectorOutputJsonSchema = z.toJSONSchema(retrospectorOutput);
