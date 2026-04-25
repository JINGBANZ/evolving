import type { DiffStats } from "../schema/log-entry.js";
import { countAssertions } from "./count-assertions.js";
import { isTestFile } from "./is-test-file.js";

export interface GitDiffFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  linesAdded: number;
  linesRemoved: number;
  /** Populated only for test files. */
  addedLines: string[];
  /** Populated only for test files. */
  removedLines: string[];
}

export interface GitDiffSummary {
  files: GitDiffFile[];
}

function extension(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot);
}

export function classifyDiff(
  summary: GitDiffSummary,
  testFilePatterns: readonly string[],
): DiffStats {
  const codeFilesChanged: string[] = [];
  const testFilesChanged: string[] = [];
  let codeLinesAdded = 0;
  let codeLinesRemoved = 0;
  let testLinesAdded = 0;
  let testLinesRemoved = 0;
  let assertionsAdded = 0;
  let assertionsRemoved = 0;
  let testsDeleted = 0;

  for (const file of summary.files) {
    const isTest = isTestFile(file.path, testFilePatterns);
    if (isTest) {
      testFilesChanged.push(file.path);
      testLinesAdded += file.linesAdded;
      testLinesRemoved += file.linesRemoved;
      const ext = extension(file.path);
      assertionsAdded += countAssertions(file.addedLines, ext);
      assertionsRemoved += countAssertions(file.removedLines, ext);
      if (file.status === "deleted") testsDeleted += 1;
    } else {
      codeFilesChanged.push(file.path);
      codeLinesAdded += file.linesAdded;
      codeLinesRemoved += file.linesRemoved;
    }
  }

  return {
    codeFilesChanged,
    testFilesChanged,
    codeLinesAdded,
    codeLinesRemoved,
    testLinesAdded,
    testLinesRemoved,
    assertionsAdded,
    assertionsRemoved,
    testsDeleted,
  };
}
