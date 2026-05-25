import { describe, expect, it } from "bun:test";
import { errorMessage } from "./error-message.js";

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
