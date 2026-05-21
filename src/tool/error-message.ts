/**
 * `errorMessage` — shared error-to-string formatter used across the
 * `src/tool/` modules to render `unknown` caught values into a string for
 * `ToolResult.data`. Centralized so adding a new tool stays consistent and
 * the five identical copies don't drift.
 */

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
