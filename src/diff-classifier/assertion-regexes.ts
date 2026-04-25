// JS/TS: `\.toBe[A-Z]\w*\(` matches jest-style negated/typed matchers
// (`.toBeNull(`, `.toBeTruthy(`, `.toBeGreaterThan(`, etc.). Plain `.toBe(`
// equality is intentionally NOT counted separately here — every `.toBe(`
// already has an `expect(` paired to it, which the first pattern catches.
export const assertionPatterns: Record<string, RegExp[]> = {
  ".ts": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".tsx": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".js": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".jsx": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  // Python: \bassert\b catches both `assert x == y` and `assert(x)`.
  ".py": [/\bassert\b/g, /\bself\.assert\w+\s*\(/g, /\bpytest\.(?:raises|approx|warns)\s*\(/g],
};
