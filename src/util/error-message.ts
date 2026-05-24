/**
 * `errorMessage` — shared error-to-string formatter used to render `unknown`
 * caught values into a stable string for log entries, CLI output, and adapter
 * failure paths. Centralized so the formatting stays consistent across modules.
 */

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
