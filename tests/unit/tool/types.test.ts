import { describe, expect, test } from "bun:test";
import { applyHardBackstop, DEFAULT_MAX_RESULT_SIZE_CHARS } from "../../../src/tool/types.js";

describe("applyHardBackstop", () => {
  test("returns input unchanged when within limit", () => {
    expect(applyHardBackstop("abc", 10)).toBe("abc");
  });

  test("slices and appends marker when over the limit", () => {
    const result = applyHardBackstop("a".repeat(20), 5);
    expect(result.startsWith("aaaaa\n\n... [hard backstop:")).toBe(true);
    expect(result).toContain("exceeded 5 chars");
  });

  test("default cap is 100k chars", () => {
    expect(DEFAULT_MAX_RESULT_SIZE_CHARS).toBe(100_000);
    const big = "x".repeat(DEFAULT_MAX_RESULT_SIZE_CHARS + 1);
    const result = applyHardBackstop(big);
    expect(result.length).toBeLessThan(big.length + 200);
    expect(result).toContain("hard backstop");
  });
});
