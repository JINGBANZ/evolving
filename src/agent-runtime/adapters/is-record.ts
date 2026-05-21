/**
 * Shared micro-helper used by adapter JSONL/stream parsers. Narrows an
 * `unknown` to a plain object with string keys, excluding arrays and
 * `null`. Using a type guard removes the need for `as Record<string,
 * unknown>` casts at call sites.
 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
