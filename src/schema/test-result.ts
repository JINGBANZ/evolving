import { z } from "zod";

export const testResult = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  coverage: z.number().min(0).max(100),
  raw: z.string(),
  success: z.boolean(),
});

export type TestResult = z.infer<typeof testResult>;

export const testResultJsonSchema = z.toJSONSchema(testResult);
