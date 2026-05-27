import { describe, expect, it } from "bun:test";
import { summarize, truncate } from "../../../src/util/strings.js";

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

describe("truncate", () => {
  it("returns the string unchanged when within max", () => {
    expect(truncate("short", 100)).toBe("short");
  });

  it("returns the string unchanged at exactly max length", () => {
    expect(truncate("abcde", 5)).toBe("abcde");
  });

  it("reproduces the run.ts single-char ellipsis behavior", () => {
    // ellipsis "…" is one char, counted toward max.
    const out = truncate("abcdef", 4);
    expect(out).toBe("abc…");
    expect(out.length).toBe(4);
  });

  it("reproduces the sandbox-violations three-dot ellipsis behavior", () => {
    // ellipsis "..." is three chars; slice math reserves room for it.
    const out = truncate("abcdefghij", 6, "...");
    expect(out).toBe("abc...");
    expect(out.length).toBe(6);
  });

  it("clamps the slice to zero when the ellipsis is wider than max", () => {
    expect(truncate("abcdef", 2, "...")).toBe("...");
  });
});
