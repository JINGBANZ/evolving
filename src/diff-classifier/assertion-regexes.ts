export const assertionPatterns: Record<string, RegExp[]> = {
  ".ts": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".tsx": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".js": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  ".jsx": [/\bexpect\s*\(/g, /\bassert(?:\.\w+)?\s*\(/g, /\.toBe[A-Z]\w*\(/g],
  // Python: \bassert\b catches both `assert x == y` and `assert(x)`.
  ".py": [/\bassert\b/g, /\bself\.assert\w+\s*\(/g, /\bpytest\.(?:raises|approx|warns)\s*\(/g],
};
