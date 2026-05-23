// JS/TS: `\.toBe[A-Z]\w*\(` matches jest-style negated/typed matchers
// (`.toBeNull(`, `.toBeTruthy(`, `.toBeGreaterThan(`, etc.). Plain `.toBe(`
// equality is intentionally NOT counted separately here — every `.toBe(`
// already has an `expect(` paired to it, which the first pattern catches.
const jsLikeAssertionPatterns: RegExp[] = [
  /\bexpect\s*\(/g,
  /\bassert(?:\.\w+)?\s*\(/g,
  /\.toBe[A-Z]\w*\(/g,
];

export const assertionPatterns: Record<string, RegExp[]> = {
  ".ts": jsLikeAssertionPatterns,
  ".tsx": jsLikeAssertionPatterns,
  ".js": jsLikeAssertionPatterns,
  ".jsx": jsLikeAssertionPatterns,
  // Python: \bassert\b catches both `assert x == y` and `assert(x)`.
  ".py": [/\bassert\b/g, /\bself\.assert\w+\s*\(/g, /\bpytest\.(?:raises|approx|warns)\s*\(/g],
};
