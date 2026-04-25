import { describe, expect, test } from "bun:test";
import { countAssertions } from "../../../src/diff-classifier/count-assertions.js";

describe("countAssertions — TypeScript", () => {
  test("counts expect() and .toBeXxx() matchers separately", () => {
    // expect( matches; .toBeNull( matches /\.toBe[A-Z]\w*\(/g — uppercase after toBe required.
    expect(countAssertions(["expect(x).toBeNull();"], ".ts")).toBe(2);
  });

  test("plain .toBe( does not match (no uppercase suffix)", () => {
    expect(countAssertions(["expect(x).toBe(1);"], ".ts")).toBe(1);
  });

  test("counts assert.eq, assert()", () => {
    expect(countAssertions(["assert.equal(x, y);", "assert(cond);"], ".ts")).toBe(2);
  });

  test("ignores non-assertion lines but matches expect( verbatim", () => {
    const lines = [
      "// expect(x).toBeNull();",
      "import { expect } from 'bun:test';",
      "const expected = 1;",
    ];
    // Documented false-positive surface — the comment line still counts (regex is coarse).
    // Comment line: expect( + .toBeNull( = 2; import has no `(` after expect; const has none.
    expect(countAssertions(lines, ".ts")).toBe(2);
  });

  test("multiple expect() per line", () => {
    expect(countAssertions(["expect(a).toBeTruthy(); expect(b).toBeFalsy();"], ".ts")).toBe(4);
  });
});

describe("countAssertions — Python", () => {
  test("counts assert x == y", () => {
    expect(countAssertions(["assert x == y"], ".py")).toBe(1);
  });

  test("counts assert(x)", () => {
    expect(countAssertions(["assert(x)"], ".py")).toBe(1);
  });

  test("counts self.assertEqual", () => {
    expect(countAssertions(["self.assertEqual(a, b)"], ".py")).toBe(1);
  });

  test("counts pytest.raises/approx/warns", () => {
    expect(
      countAssertions(
        ["with pytest.raises(ValueError):", "pytest.approx(x, 0.1)", "pytest.warns(Warning)"],
        ".py",
      ),
    ).toBe(3);
  });

  test("unassociated keyword isn't matched", () => {
    expect(countAssertions(["asserting = True"], ".py")).toBe(0);
  });
});

describe("countAssertions — unknown extension", () => {
  test("returns 0 for unrecognised language", () => {
    expect(countAssertions(["expect(x).toBe(1);"], ".go")).toBe(0);
  });
});
