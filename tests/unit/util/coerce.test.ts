import { describe, expect, it } from "bun:test";
import { isRecord, numberOr, stringOr } from "../../../src/util/coerce.js";

describe("isRecord", () => {
  it("accepts a plain object", () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord({})).toBe(true);
  });

  it("rejects arrays, null, and primitives", () => {
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("s")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});

describe("numberOr", () => {
  it("returns finite numbers unchanged", () => {
    expect(numberOr(5, 0)).toBe(5);
    expect(numberOr(0, 9)).toBe(0);
    expect(numberOr(-1.5, 0)).toBe(-1.5);
  });

  it("returns the fallback for non-finite or non-number values", () => {
    expect(numberOr(Number.NaN, 7)).toBe(7);
    expect(numberOr(Number.POSITIVE_INFINITY, 7)).toBe(7);
    expect(numberOr("3", 7)).toBe(7);
    expect(numberOr(null, 7)).toBe(7);
  });
});

describe("stringOr", () => {
  it("returns strings unchanged", () => {
    expect(stringOr("hi")).toBe("hi");
    expect(stringOr("")).toBe("");
  });

  it("returns the fallback for non-string values", () => {
    expect(stringOr(42)).toBe("");
    expect(stringOr(null, "x")).toBe("x");
    expect(stringOr(undefined, "y")).toBe("y");
  });
});
