/**
 * Guards that narrow an `unknown` to a concrete type with a fallback.
 * Used by the adapter JSONL/stream parsers to read loosely-typed values out
 * of decoded JSON without scattering `as`-casts at every access. Kept here
 * (rather than beside the adapters) because the narrowings are
 * domain-agnostic — any module decoding untrusted JSON can reuse them.
 */

/**
 * Narrow an `unknown` to a plain object with string keys, excluding arrays
 * and `null`. Removes the need for `as Record<string, unknown>` casts at
 * call sites.
 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Return `v` when it is a finite number, otherwise `fallback`. */
export function numberOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Return `v` when it is a string, otherwise `fallback` (default `""`). */
export function stringOr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
