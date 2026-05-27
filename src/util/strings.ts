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

/**
 * Truncate `s` to at most `max` characters, appending `ellipsis` (counted
 * toward `max`) when truncation occurs. The ellipsis length drives the
 * slice math, so callers can pass `"…"` (one char) or `"..."` (three) and
 * get a result that never exceeds `max`. Strings already within `max` are
 * returned unchanged.
 */
export function truncate(s: string, max: number, ellipsis = "…"): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - ellipsis.length))}${ellipsis}`;
}
