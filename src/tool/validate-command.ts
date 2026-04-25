/**
 * Pure validator for shell commands. Two invariants:
 *
 *   1. Compound operators are always rejected (layer-1 framework-disallowed
 *      per `wiki/specification.md` §10 — never overridable by config).
 *   2. The command must appear verbatim in the caller-supplied allowlist
 *      (exact match, not prefix or pattern).
 *
 * Used by:
 *   - the `runCommand` tool exposed to the Worker;
 *   - the orchestrator when running scalar-metric commands (spec §10:
 *     "metric commands execute under the same command-whitelist machinery
 *     as `runCommand`").
 *
 * Pure on purpose — no I/O, no spawn — so both call sites share the same
 * gate without coupling the orchestrator to the tool layer.
 */

const COMPOUND_OPERATORS = [";", "&&", "||", "|", "`", "$("] as const;

export type ValidateCommandResult = { ok: true } | { ok: false; reason: string };

export function validateCommand(
  command: string,
  allowedCommands: readonly string[],
): ValidateCommandResult {
  const trimmed = command.trim();
  if (!trimmed) {
    return { ok: false, reason: "command is empty" };
  }

  const compound = COMPOUND_OPERATORS.find((op) => trimmed.includes(op));
  if (compound) {
    return {
      ok: false,
      reason: `command contains compound operator '${compound}' — compound commands are rejected unconditionally`,
    };
  }

  if (!allowedCommands.includes(trimmed)) {
    return {
      ok: false,
      reason: `command is not in the allowlist (exact-match required)`,
    };
  }

  return { ok: true };
}

/**
 * Whitespace-aware argv tokenizer. Honors single and double quotes so
 * commands like `git commit -m "msg"` split correctly when run with
 * `shell: false`. Compound operators are already rejected before this
 * runs, so we don't need to escape shell metacharacters here.
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}
