import { describe, expect, test } from "bun:test";
import { testResult, testResultJsonSchema } from "../../../src/schema/test-result.js";

describe("testResult schema", () => {
  test("parses a valid result", () => {
    const input = {
      passed: 42,
      failed: 0,
      skipped: 1,
      coverage: 87.5,
      raw: "All tests passed",
      success: true,
    };
    expect(testResult.parse(input)).toEqual(input);
  });

  test("rejects missing fields", () => {
    const r = testResult.safeParse({ passed: 1, failed: 0 });
    expect(r.success).toBe(false);
  });

  test("rejects non-numeric passed", () => {
    const r = testResult.safeParse({
      passed: "1",
      failed: 0,
      skipped: 0,
      coverage: 100,
      raw: "",
      success: true,
    });
    expect(r.success).toBe(false);
  });

  test("rejects non-boolean success", () => {
    const r = testResult.safeParse({
      passed: 1,
      failed: 0,
      skipped: 0,
      coverage: 100,
      raw: "",
      success: "yes",
    });
    expect(r.success).toBe(false);
  });

  test("exports a JSON Schema snapshot", () => {
    expect(testResultJsonSchema).toMatchSnapshot();
  });
});
