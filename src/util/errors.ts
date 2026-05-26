/**
 * Helpers for reading information out of caught `unknown` values. Catch
 * blocks across the codebase receive `unknown`; these centralize the two
 * narrowings we repeat — turning an error into a display string, and
 * extracting an errno `code` — so the casts live in exactly one place.
 */

/**
 * Render a caught `unknown` into a stable string for log entries, CLI
 * output, and adapter failure paths. Centralized so the formatting stays
 * consistent across modules.
 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Extract the `.code` string from an errno-like error (e.g. "ENOENT",
 * "EEXIST", "EPERM"), or `undefined` when the value is not an object
 * carrying a string `code`. Replaces the `(err as NodeJS.ErrnoException).code`
 * cast that catch blocks previously repeated verbatim. Comparisons at call
 * sites only ever test against string codes, so returning `undefined` for
 * non-errno values preserves their behavior exactly.
 */
export function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
