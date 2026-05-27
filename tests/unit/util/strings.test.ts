import { describe, expect, it } from "bun:test";
import { summarize } from "../../../src/util/strings.js";

describe("summarize", () => {
  it("collapses internal whitespace and trims the ends", () => {
    expect(summarize("  a\n\tb   c  ", 100)).toBe("a b c");
  });

  it("returns the string unchanged when within max", () => {
    expect(summarize("short", 100)).toBe("short");
  });

  it("returns the string unchanged at exactly max length", () => {
    expect(summarize("abcde", 5)).toBe("abcde");
  });

  it("truncates with an ellipsis when longer than max", () => {
    expect(summarize("abcdef", 4)).toBe("abc…");
  });

  it("counts the ellipsis toward max", () => {
    const out = summarize("abcdefghij", 5);
    expect(out).toBe("abcd…");
    expect(out.length).toBe(5);
  });
});
