/**
 * Generic string-shaping helpers shared across modules.
 */

/**
 * Collapse a string's internal whitespace to single spaces, trim the ends,
 * and truncate to `max` characters (appending an ellipsis when truncated).
 * Shared by the crash-learnings classifier and the cycle loop, which
 * previously each carried a verbatim copy differing only in their default
 * max. Callers pass `max` explicitly.
 */
export function summarize(s: string, max: number): string {
  const flat = s.trim().replace(/\s+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
