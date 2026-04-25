import { assertionPatterns } from "./assertion-regexes.js";

export function countAssertions(lines: readonly string[], extension: string): number {
  const patterns = assertionPatterns[extension];
  if (!patterns) return 0;
  let total = 0;
  for (const line of lines) {
    for (const pattern of patterns) {
      const matches = line.match(pattern);
      if (matches) total += matches.length;
    }
  }
  return total;
}
