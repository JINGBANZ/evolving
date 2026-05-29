import picomatch from "picomatch";

export function isTestFile(path: string, patterns: readonly string[]): boolean {
  // Defensive: a validated config can't supply an empty pattern list (the
  // schema's `testFilePatterns` is `.min(1)` or defaulted), but isTestFile is
  // also called with caller-supplied lists, so guard rather than feed [] to
  // picomatch (which would match nothing and silently classify all as code).
  if (patterns.length === 0) return false;
  return picomatch.isMatch(path, [...patterns]);
}
