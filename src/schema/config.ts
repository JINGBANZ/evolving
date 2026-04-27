import { z } from "zod";

const metricEntry = z.object({
  command: z.string().min(1),
  direction: z.enum(["lower", "higher"]).optional(),
  sampleEveryNCycles: z.number().int().positive().optional(),
});

// Per-backend fields are merged via a discriminated union on `backend`.
// Common fields (`timeoutMinutes`, `timeBudget`) are repeated in each variant
// rather than spread from a base — Zod's discriminated unions don't support
// `extend` cleanly, and the duplication is small.

const timeBudget = z.object({
  scout: z.number().positive(),
  worker: z.number().positive(),
  gatekeeper: z.number().positive(),
});

const claudeCliRuntime = z.object({
  backend: z.literal("claude-cli"),
  timeoutMinutes: z.number().positive(),
  timeBudget,
});

const aiSdkRuntime = z.object({
  backend: z.literal("ai-sdk"),
  /**
   * AI Gateway model id (e.g. "anthropic/claude-sonnet-4.5", "openai/gpt-5").
   * AI SDK routes string models through Vercel AI Gateway by default — set
   * `AI_GATEWAY_API_KEY` in the environment.
   */
  model: z.string().min(1),
  /**
   * Maximum step count for the inner tool-calling loop. Optional; the runtime
   * picks a safe default if omitted.
   */
  maxSteps: z.number().int().positive().optional(),
  timeoutMinutes: z.number().positive(),
  timeBudget,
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
  runtime: z.discriminatedUnion("backend", [claudeCliRuntime, aiSdkRuntime]),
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

/**
 * The set of backend names the schema accepts. Derived from the discriminated
 * union options so it stays in sync — adding a variant to the union extends
 * this automatically; an init/CLI registry that uses `Record<BackendName, _>`
 * then fails to compile until the new backend is wired through.
 */
export type BackendName = Config["runtime"]["backend"];
export const BACKEND_NAMES = config.shape.runtime.options.map(
  (opt) => opt.shape.backend.value,
) as readonly BackendName[];

export const configJsonSchema = z.toJSONSchema(config);
