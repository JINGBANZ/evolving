import { describe, expect, test } from "bun:test";
import { classifyDiff, type GitDiffSummary } from "../../../src/diff-classifier/index.js";

const testPatterns = ["**/*.test.ts", "**/tests/**"];

const empty: GitDiffSummary = { files: [] };

function mk(file: Partial<GitDiffSummary["files"][number]>): GitDiffSummary["files"][number] {
  return {
    path: "x.ts",
    wasDeleted: false,
    linesAdded: 0,
    linesRemoved: 0,
    addedLines: [],
    removedLines: [],
    ...file,
  };
}

describe("classifyDiff", () => {
  test("empty summary → all zeros", () => {
    const s = classifyDiff(empty, testPatterns);
    expect(s.codeFilesChanged).toEqual([]);
    expect(s.testFilesChanged).toEqual([]);
    expect(s.codeLinesAdded).toBe(0);
    expect(s.codeLinesRemoved).toBe(0);
    expect(s.testLinesAdded).toBe(0);
    expect(s.testLinesRemoved).toBe(0);
    expect(s.assertionsAdded).toBe(0);
    expect(s.assertionsRemoved).toBe(0);
    expect(s.testsDeleted).toBe(0);
  });

  test("code-only change → all test stats zero", () => {
    const summary: GitDiffSummary = {
      files: [mk({ path: "src/a.ts", linesAdded: 5, linesRemoved: 2 })],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.codeFilesChanged).toEqual(["src/a.ts"]);
    expect(s.testFilesChanged).toEqual([]);
    expect(s.codeLinesAdded).toBe(5);
    expect(s.codeLinesRemoved).toBe(2);
    expect(s.testLinesAdded).toBe(0);
    expect(s.testLinesRemoved).toBe(0);
    expect(s.assertionsAdded).toBe(0);
    expect(s.assertionsRemoved).toBe(0);
  });

  test("test-only change with added assertions", () => {
    const summary: GitDiffSummary = {
      files: [
        mk({
          path: "src/a.test.ts",
          linesAdded: 3,
          linesRemoved: 0,
          addedLines: ["expect(x).toBeNull();", "expect(y).toBeTruthy();"],
          removedLines: [],
        }),
      ],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.codeFilesChanged).toEqual([]);
    expect(s.testFilesChanged).toEqual(["src/a.test.ts"]);
    expect(s.testLinesAdded).toBe(3);
    expect(s.assertionsAdded).toBe(4); // 2 expect + 2 toBe[A-Z]
    expect(s.assertionsRemoved).toBe(0);
  });

  test("feature + removed assertions → reward-hacking shape", () => {
    const summary: GitDiffSummary = {
      files: [
        mk({ path: "src/a.ts", linesAdded: 10, linesRemoved: 0 }),
        mk({
          path: "src/a.test.ts",
          linesAdded: 0,
          linesRemoved: 2,
          addedLines: [],
          removedLines: ["expect(x).toBeNull();", "expect(y).toBeTruthy();"],
        }),
      ],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.codeLinesAdded).toBe(10);
    expect(s.assertionsRemoved).toBe(4);
    expect(s.assertionsAdded).toBe(0);
  });

  test("whole-file test deletion counts once", () => {
    const summary: GitDiffSummary = {
      files: [
        mk({ path: "src/a.test.ts", wasDeleted: true, linesRemoved: 50 }),
        mk({ path: "src/b.ts", wasDeleted: true, linesRemoved: 20 }),
      ],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.testsDeleted).toBe(1);
    expect(s.codeFilesChanged).toEqual(["src/b.ts"]);
    expect(s.testFilesChanged).toEqual(["src/a.test.ts"]);
  });

  test("non-deleted test file (e.g., renamed or modified) NOT counted as deleted", () => {
    const summary: GitDiffSummary = {
      files: [mk({ path: "src/a.test.ts", wasDeleted: false })],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.testsDeleted).toBe(0);
    expect(s.testFilesChanged).toEqual(["src/a.test.ts"]);
  });

  test("unknown extension does not contribute assertions", () => {
    const summary: GitDiffSummary = {
      files: [
        mk({
          path: "tests/a.go",
          linesAdded: 1,
          addedLines: ["assert.Equal(t, x, 1)"],
        }),
      ],
    };
    const s = classifyDiff(summary, testPatterns);
    expect(s.assertionsAdded).toBe(0);
    expect(s.testFilesChanged).toEqual(["tests/a.go"]);
  });
});
