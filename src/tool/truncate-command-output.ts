/**
 * Head-truncation for long command output (stdout/stderr from `runCommand`).
 *
 * Keeps the first `maxChars` of the output intact, appends a marker noting
 * how many lines were dropped, and optionally spills the full output to a
 * temp file so the agent can re-read specific sections via `readFile` if it
 * decides the tail matters.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface CommandTruncationResult {
  output: string;
  wasTruncated: boolean;
  /** Absolute path to the full output on disk, when truncated. */
  fullOutputPath?: string;
}

export function truncateCommandOutput(
  content: string,
  maxChars: number,
): CommandTruncationResult {
  if (content.length <= maxChars) {
    return { output: content, wasTruncated: false };
  }

  const head = content.slice(0, maxChars);
  const droppedLines = countLinesAfter(content, maxChars);
  const fullOutputPath = spillToTempFile(content);

  return {
    output:
      `${head}\n\n` +
      `... [${droppedLines} lines truncated — full output at ${fullOutputPath}] ...`,
    wasTruncated: true,
    fullOutputPath,
  };
}

function countLinesAfter(content: string, offset: number): number {
  let lines = 0;
  for (let i = offset; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* \n */) lines++;
  }
  // If the remaining segment doesn't end with \n, it's still a partial line.
  if (content.length > offset && content.charCodeAt(content.length - 1) !== 10) {
    lines += 1;
  }
  return lines;
}

function spillToTempFile(content: string): string {
  const suffix = Math.random().toString(36).slice(2, 8);
  const filename = `evolving-runcommand-${Date.now()}-${suffix}.log`;
  const path = join(tmpdir(), filename);
  writeFileSync(path, content, "utf8");
  return path;
}
