import picomatch from "picomatch";

export function isTestFile(path: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  return picomatch.isMatch(path, patterns as string[]);
}
