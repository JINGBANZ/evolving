import { describe, expect, test } from "bun:test";
import { isTestFile } from "../../../src/diff-classifier/is-test-file.js";

const defaultPatterns = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
  "**/*.test.js",
  "**/*.test.jsx",
  "**/*.spec.js",
  "**/*_test.py",
  "**/test_*.py",
  "**/tests/**",
  "**/test/**",
  "**/__tests__/**",
];

describe("isTestFile", () => {
  test.each([
    ["src/parser.test.ts", true],
    ["src/deep/nested/handler.test.tsx", true],
    ["src/auth.spec.ts", true],
    ["src/auth.spec.js", true],
    ["tests/integration/api.ts", true],
    ["test/smoke.ts", true],
    ["pkg/__tests__/util.ts", true],
    ["src/lib/util_test.py", true],
    ["src/lib/test_util.py", true],
    ["src/lib/util.py", false],
    ["src/parser.ts", false],
    ["atest/foo.ts", false],
    ["src/testimonials.ts", false],
    ["src/spectrum.ts", false],
    ["README.md", false],
  ] as const)("%s → %s", (path, expected) => {
    expect(isTestFile(path, defaultPatterns)).toBe(expected);
  });

  test("empty pattern list classifies nothing as test", () => {
    expect(isTestFile("a.test.ts", [])).toBe(false);
  });
});
