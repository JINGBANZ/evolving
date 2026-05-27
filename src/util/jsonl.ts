/**
 * Shared line-parser for the codebase's append-only JSONL logs. Every
 * loader (`loadHistory`, the sandbox-violations reader) walked the same
 * loop verbatim: split on newlines, trim, skip blanks, `JSON.parse` each
 * line, then validate the decoded value — counting both parse failures
 * and validation rejects as "malformed". Centralizing it kills the
 * drift-prone duplication and gives every loader the same skip semantics.
 */

export interface ParseJsonlResult<T> {
  records: T[];
  /** Count of non-blank lines that failed to parse or failed validation. */
  malformedSkipped: number;
}

/**
 * Parse `raw` as JSONL: one JSON value per line, blank lines ignored.
 * Each decoded value is passed to `validate`, which returns the accepted
 * record or `null` to reject it. Lines that fail `JSON.parse` or that
 * `validate` rejects are counted in `malformedSkipped` rather than
 * throwing — a partially-corrupt log shouldn't halt the caller.
 */
export function parseJsonl<T>(
  raw: string,
  validate: (parsed: unknown) => T | null,
): ParseJsonlResult<T> {
  const records: T[] = [];
  let malformedSkipped = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedSkipped++;
      continue;
    }
    const record = validate(parsed);
    if (record !== null) {
      records.push(record);
    } else {
      malformedSkipped++;
    }
  }
  return { records, malformedSkipped };
}
