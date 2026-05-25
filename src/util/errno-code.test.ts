import { describe, expect, it } from "bun:test";
import { errnoCode } from "./errno-code.js";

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
