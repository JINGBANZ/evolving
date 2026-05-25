/**
 * `errnoCode` — extract the `.code` string from an errno-like error
 * (e.g. "ENOENT", "EEXIST", "EPERM"), or `undefined` when the value is
 * not an object carrying a string `code`. Centralizes the
 * `(err as NodeJS.ErrnoException).code` cast that the persistence layer
 * (and other catch blocks) previously repeated verbatim. Comparisons at
 * call sites only ever test against string codes, so returning
 * `undefined` for non-errno values preserves their behavior exactly.
 */

export function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
