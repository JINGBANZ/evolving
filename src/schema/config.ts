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

/**
 * Default list of test-file glob patterns. Used as the runtime fallback when
 * the config omits `diff.testFilePatterns`, and as the schema-level default
 * when `diff` is supplied without an explicit `testFilePatterns`.
 */
export const LEGACY_TEST_FILE_PATTERNS: string[] = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
  "**/*.test.js",
  "**/*.test.jsx",
  "**/*.spec.js",
  "**/*_test.py",
  "**/test_*.py",
  "**/tests/**",
  "**/test/**",
  "**/__tests__/**",
];

/**
 * Optional setup hook describing how the project installs dependencies and
 * how the runtime can detect a cached install. Empty defaults mean "no setup
 * action required" — preserves the legacy shape where setup didn't exist.
 */
export const SetupSchema = z.object({
  command: z.string().default(""),
  markerFile: z.string().default(""),
  installedSentinel: z.string().default(""),
});

/** Sandbox network policy: `allow` keeps current behavior; `deny` isolates. */
export const RuntimeNetworkSchema = z.enum(["allow", "deny"]);

/**
 * Environment variables to forward into the sandbox by name. The inner
 * `passthrough` defaults to `[]` when the object is supplied without it.
 */
export const RuntimeEnvSchema = z.object({
  passthrough: z.array(z.string()).default([]),
});

// `network` and `env` are `.optional()` (not `.default()`) so the inferred
// output type stays `T | undefined`. Behavioural defaults (network="allow",
// env.passthrough=[]) are applied at consumer-time via small helpers, mirroring
// how `getTestFilePatterns` resolves the diff fallback below.
const claudeCodeRuntime = z.object({
  backend: z.literal("claude-code"),
  timeoutMinutes: z.number().positive(),
  timeBudget,
  network: RuntimeNetworkSchema.optional(),
  env: RuntimeEnvSchema.optional(),
  /**
   * Hosts the agent's bash sandbox is allowed to reach. Read by
   * `runtimeFromConfig` and threaded into the claude-code adapter for
   * inline `--settings` JSON (`sandbox.network.allowedDomains`). When
   * omitted, the dispatcher falls back to `["api.anthropic.com"]` —
   * the model API host is the project-wide default. Per-project
   * additions extend the list. ADR 019.
   */
  allowedDomains: z.array(z.string()).optional(),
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
  network: RuntimeNetworkSchema.optional(),
  env: RuntimeEnvSchema.optional(),
});

const codexRuntime = z.object({
  backend: z.literal("codex"),
  /**
   * Codex model id (e.g. "gpt-5-codex", "gpt-5.4"). Passed verbatim to
   * `codex exec --model`. Optional: when omitted, the adapter drops the
   * `--model` flag and codex uses its own configured default model (like
   * the claude-code backend, which never takes a model). Authentication is
   * the user's responsibility; the adapter assumes a working codex install
   * (see codex's own docs for the supported auth mechanisms).
   */
  model: z.string().min(1).optional(),
  timeoutMinutes: z.number().positive(),
  timeBudget,
  network: RuntimeNetworkSchema.optional(),
  env: RuntimeEnvSchema.optional(),
});

export const config = z.object({
  version: z.literal(1),
  goal: z.string().min(1),
  testing: z.object({
    command: z.string().min(1),
  }),
  runtime: z.discriminatedUnion("backend", [claudeCodeRuntime, aiSdkRuntime, codexRuntime]),
  // `setup` and `diff` are `.optional()` (no default) so the inferred output
  // type leaves them undefined when omitted.
  setup: SetupSchema.optional(),
  diff: z
    .object({
      testFilePatterns: z
        .array(z.string())
        .min(1, "testFilePatterns must not be empty")
        .default([...LEGACY_TEST_FILE_PATTERNS]),
    })
    .optional(),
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

/**
 * Resolve the test-file glob list for a config, preferring the new
 * `diff.testFilePatterns` field, falling back to {@link LEGACY_TEST_FILE_PATTERNS}.
 */
export function getTestFilePatterns(c: {
  diff?: { testFilePatterns?: string[] } | undefined;
}): string[] {
  return c.diff?.testFilePatterns ?? [...LEGACY_TEST_FILE_PATTERNS];
}
