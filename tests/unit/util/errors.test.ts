import { describe, expect, it } from "bun:test";
import { errnoCode, errorMessage } from "../../../src/util/errors.js";

describe("errorMessage", () => {
  it("returns the message of an Error", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
  });

  it("returns the message of an Error subclass", () => {
    class CustomError extends Error {}
    expect(errorMessage(new CustomError("custom"))).toBe("custom");
  });

  it("coerces non-Error values to a string", () => {
    expect(errorMessage("plain string")).toBe("plain string");
    expect(errorMessage(42)).toBe("42");
  });

  it("coerces null and undefined to a string", () => {
    expect(errorMessage(null)).toBe("null");
    expect(errorMessage(undefined)).toBe("undefined");
  });

  it("coerces a plain object to a string", () => {
    expect(errorMessage({ foo: "bar" })).toBe("[object Object]");
  });
});

describe("errnoCode", () => {
  it("returns the string code of an errno-like error", () => {
    const err = Object.assign(new Error("missing"), { code: "ENOENT" });
    expect(errnoCode(err)).toBe("ENOENT");
  });

  it("returns the code from a plain object carrying one", () => {
    expect(errnoCode({ code: "EEXIST" })).toBe("EEXIST");
  });

  it("returns undefined when there is no code property", () => {
    expect(errnoCode(new Error("boom"))).toBeUndefined();
  });

  it("returns undefined when code is not a string", () => {
    expect(errnoCode({ code: 42 })).toBeUndefined();
  });

  it("returns undefined for null and non-object values", () => {
    expect(errnoCode(null)).toBeUndefined();
    expect(errnoCode(undefined)).toBeUndefined();
    expect(errnoCode("ENOENT")).toBeUndefined();
  });
});
