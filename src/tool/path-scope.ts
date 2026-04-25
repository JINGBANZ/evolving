/**
 * Layer-1 cwd-scope check for any tool that takes a filesystem path.
 *
 * Two-stage:
 *   1. Lexical — `resolve(cwd, input)` collapses `..`. The result must
 *      start with `resolve(cwd)`. Catches obvious traversal.
 *   2. Symlink-aware — if the entity exists, `realpath()` it (and the
 *      cwd) and re-check the prefix. Defeats an in-repo symlink that
 *      points outside the working directory.
 *
 * If the entity does not exist (e.g. `readFile` on a missing path,
 * `writeFile` creating a new file), the lexical check stands and the
 * underlying operation surfaces the absent-path error itself.
 *
 * This is a layer-1 framework-disallowed invariant per
 * `wiki/specification.md` §10 — never overridable by config.
 */

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

export type PathScopeResult = { ok: true; absolute: string } | { ok: false; error: string };

export async function resolveInsideCwd(inputPath: string, cwd: string): Promise<PathScopeResult> {
  const cwdLexical = resolve(cwd);
  const absoluteLexical = resolve(cwdLexical, inputPath);
  if (!isPrefixed(absoluteLexical, cwdLexical)) {
    return { ok: false, error: outsideMsg(inputPath) };
  }

  // realpath cwd up front so both branches (entity exists / doesn't) can
  // anchor to the canonical form. macOS's /var → /private/var symlink would
  // otherwise leave non-existent paths lexical and existing ones realpath'd —
  // an asymmetry that breaks downstream callers using `relative()`.
  const cwdReal = await realpath(cwdLexical).catch(() => cwdLexical);

  let real: string;
  try {
    real = await realpath(absoluteLexical);
  } catch {
    return { ok: true, absolute: resolve(cwdReal, inputPath) };
  }

  if (!isPrefixed(real, cwdReal)) {
    return { ok: false, error: outsideMsg(inputPath) };
  }
  return { ok: true, absolute: real };
}

function isPrefixed(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function outsideMsg(inputPath: string): string {
  return `path '${inputPath}' resolves outside the working directory`;
}
