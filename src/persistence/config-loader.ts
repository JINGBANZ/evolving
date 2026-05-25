/**
 * Loads `.evolving/config.json` from disk and validates it against the
 * Zod schema in `src/schema/config.ts`. The orchestrator calls this once
 * at startup; agent-runtime code never reads the config file directly.
 *
 * Validation failure is fatal — there is no "best-effort" load. If the
 * config is malformed, the run cannot proceed, and a clear error message
 * is more useful than a partial config that quietly disagrees with the
 * spec's invariants.
 *
 * The schema in `src/schema/config.ts` is the single source of truth for
 * required vs. optional fields and for any defaults. This loader does
 * NOT fill missing fields — soft-filling here would create a dual
 * source of truth that drifts the moment the schema gains a field.
 */

import { readFile } from "node:fs/promises";
import type { ZodError } from "zod";
import { type Config, config } from "../schema/config.js";
import { errnoCode } from "../util/errno-code.js";
import { errorMessage } from "../util/error-message.js";

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export async function loadConfig(path: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      throw new ConfigError(
        `config file not found at ${path} — run \`evolving init\` to create one`,
        path,
      );
    }
    throw new ConfigError(`could not read config at ${path}: ${errorMessage(err)}`, path);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`config at ${path} is not valid JSON: ${errorMessage(err)}`, path);
  }

  const result = config.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      `config at ${path} fails validation:\n${formatIssues(result.error)}`,
      path,
    );
  }
  return result.data;
}

function formatIssues(error: ZodError): string {
  return error.issues
    .map((i) => `  - ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}
