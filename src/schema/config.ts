import { z } from "zod";

const metricEntry = z.object({
  command: z.string().min(1),
  direction: z.enum(["lower", "higher"]).optional(),
  sampleEveryNCycles: z.number().int().positive().optional(),
});

export const config = z.object({
  version: z.literal(1),
  goal: z.string().min(1),
  boundaries: z.object({
    protectedPaths: z.array(z.string()),
    allowedFileExtensions: z.array(z.string()),
    allowDelete: z.boolean(),
    allowedCommands: z.array(z.string()),
    testFilePatterns: z.array(z.string()).min(1),
  }),
  testing: z.object({
    command: z.string().min(1),
    coverageThreshold: z.number().min(0).max(100),
  }),
  runtime: z.object({
    backend: z.literal("claude-cli"),
    timeoutMinutes: z.number().positive(),
    timeBudget: z.object({
      scout: z.number().positive(),
      worker: z.number().positive(),
      gatekeeper: z.number().positive(),
    }),
  }),
  safety: z.object({
    maxCyclesWithoutProgress: z.number().int().positive(),
    maxTokensPerCycle: z.number().int().positive(),
    maxTotalTokens: z.number().int().positive(),
  }),
  retrospect: z.object({
    windowSize: z.number().int().positive(),
  }),
  metrics: z.record(z.string(), metricEntry),
});

export type Config = z.infer<typeof config>;
export type MetricEntry = z.infer<typeof metricEntry>;

export const configJsonSchema = z.toJSONSchema(config);
