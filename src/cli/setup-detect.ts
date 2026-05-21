/**
 * Setup-command auto-detection per spec §3.1. Inspects a worktree directory
 * and returns a description of how the project's dependencies should be
 * installed before cycles run.
 *
 * Detection priority (first-match wins, except for multi-ecosystem):
 *   1. `package.json#packageManager` field (e.g. `"bun@1.x"`) wins over any
 *      lockfile present — the project's stated package manager is the
 *      ground truth. Unknown values fall through to lockfile lookup.
 *   2. Single-ecosystem lockfile / marker file present → the matching
 *      `Setup` shape.
 *   3. Multiple ecosystems detected → fail-closed: caller (`init`) prints
 *      the list and aborts so the user can hand-edit `setup` in their
 *      config.
 *   4. No markers → `null` setup; install is skipped.
 *
 * The detector itself is a pure synchronous function. All filesystem
 * reads are limited to the worktree root — never recurses into
 * subdirectories.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../schema/config.js";

export type Setup = NonNullable<Config["setup"]>;

export interface SetupDetection {
  /** The detected setup, or null when no ecosystem is recognized. */
  setup: Setup | null;
  /**
   * Populated only when `setup === null` AND multiple ecosystems were
   * detected; in that case the caller must fail-closed and ask the user
   * to specify `setup` manually. The order is detection-order (stable).
   */
  multiEcosystem?: string[];
}

/**
 * Recognized ecosystem identifiers. Order matters for fail-closed
 * disambiguation — JS lockfiles, then Python, then Ruby/Go/Rust.
 */
type Ecosystem =
  | "bun"
  | "pnpm"
  | "yarn"
  | "npm"
  | "poetry"
  | "uv"
  | "pipenv"
  | "pip"
  | "ruby"
  | "go"
  | "rust";

interface EcosystemDef {
  name: Ecosystem;
  /** Markers checked at the worktree root (relative file/dir names). */
  markers: string[];
  /** Build the `Setup` shape once a marker is found. */
  build: (worktreeRoot: string) => Setup;
}

// JS install commands carry `--ignore-scripts` by default. The throwaway
// per-run worktree has no use for `prepare` / `postinstall` lifecycle
// scripts: their two common purposes are (a) installing git hooks
// (husky, lefthook, simple-git-hooks — all of which write to
// `.git/config` or `.git/hooks/`, which the sandbox correctly denies)
// and (b) compiling native modules. (a) is exactly what we want skipped;
// (b) is rare enough that the right answer is "override `setup.command`
// in .evolving/config.json when you need it" rather than "let every
// husky-using repo fail at `evolving init` time."
const ECOSYSTEMS: EcosystemDef[] = [
  {
    name: "bun",
    markers: ["bun.lock", "bun.lockb"],
    build: (root) => ({
      command: "bun install --frozen-lockfile --ignore-scripts",
      // Prefer the marker file actually present so the staleness check in
      // §3.3 doesn't hash a missing file.
      markerFile: existsSync(join(root, "bun.lock")) ? "bun.lock" : "bun.lockb",
      installedSentinel: "node_modules",
    }),
  },
  {
    name: "pnpm",
    markers: ["pnpm-lock.yaml"],
    build: () => ({
      command: "pnpm install --frozen-lockfile --ignore-scripts",
      markerFile: "pnpm-lock.yaml",
      installedSentinel: "node_modules",
    }),
  },
  {
    name: "yarn",
    markers: ["yarn.lock"],
    build: () => ({
      command: "yarn install --frozen-lockfile --ignore-scripts",
      markerFile: "yarn.lock",
      installedSentinel: "node_modules",
    }),
  },
  {
    name: "npm",
    markers: ["package-lock.json"],
    build: () => ({
      command: "npm ci --ignore-scripts",
      markerFile: "package-lock.json",
      installedSentinel: "node_modules",
    }),
  },
  {
    name: "poetry",
    markers: ["poetry.lock"],
    build: () => ({
      command: "poetry install",
      markerFile: "poetry.lock",
      installedSentinel: ".venv",
    }),
  },
  {
    name: "uv",
    markers: ["uv.lock"],
    build: () => ({
      command: "uv sync",
      markerFile: "uv.lock",
      installedSentinel: ".venv",
    }),
  },
  {
    name: "pipenv",
    markers: ["Pipfile.lock"],
    build: () => ({
      command: "pipenv install",
      markerFile: "Pipfile.lock",
      // pipenv stores the venv outside the project by default; no canonical
      // local sentinel, so fall back to the marker file.
      installedSentinel: "Pipfile.lock",
    }),
  },
  {
    name: "pip",
    markers: ["requirements.txt"],
    build: () => ({
      command: "pip install -r requirements.txt",
      markerFile: "requirements.txt",
      installedSentinel: ".venv",
    }),
  },
  {
    name: "ruby",
    markers: ["Gemfile.lock"],
    build: () => ({
      command: "bundle install",
      markerFile: "Gemfile.lock",
      installedSentinel: "vendor/bundle",
    }),
  },
  {
    name: "go",
    markers: ["go.mod"],
    build: () => ({
      command: "go mod download",
      markerFile: "go.mod",
      // Go has no canonical local install dir; fall back to the marker
      // file as the staleness signal.
      installedSentinel: "go.mod",
    }),
  },
  {
    name: "rust",
    // Prefer `Cargo.lock` when present (binary crates / committed lockfile);
    // fall back to `Cargo.toml` for library crates that don't commit a
    // lockfile per spec §3.1.
    markers: ["Cargo.lock", "Cargo.toml"],
    build: (root) => ({
      command: "cargo fetch",
      markerFile: existsSync(join(root, "Cargo.lock")) ? "Cargo.lock" : "Cargo.toml",
      installedSentinel: "target",
    }),
  },
];

/** JS ecosystems that share the `node_modules` install target. Multi-ecosystem
 *  detection ignores collisions within this set — a `bun.lock` next to a
 *  `package-lock.json` still resolves cleanly to bun. Only mixes across
 *  unrelated runtimes (e.g. bun + poetry) trip fail-closed. */
const JS_ECOSYSTEMS = new Set<Ecosystem>(["bun", "pnpm", "yarn", "npm"]);

/** Recognized `package.json#packageManager` prefixes mapped to the ecosystem. */
const PACKAGE_MANAGER_PREFIXES: Array<{ prefix: string; ecosystem: Ecosystem }> = [
  { prefix: "bun@", ecosystem: "bun" },
  { prefix: "pnpm@", ecosystem: "pnpm" },
  { prefix: "yarn@", ecosystem: "yarn" },
  { prefix: "npm@", ecosystem: "npm" },
];

function readPackageManager(worktreeRoot: string): Ecosystem | null {
  const pkgPath = join(worktreeRoot, "package.json");
  if (!existsSync(pkgPath)) return null;
  let raw: string;
  try {
    raw = readFileSync(pkgPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("packageManager" in parsed) ||
    typeof (parsed as { packageManager?: unknown }).packageManager !== "string"
  ) {
    return null;
  }
  const pm = (parsed as { packageManager: string }).packageManager.trim();
  for (const entry of PACKAGE_MANAGER_PREFIXES) {
    if (pm.startsWith(entry.prefix)) return entry.ecosystem;
  }
  return null;
}

/**
 * Some ecosystems ship synthetic markers that should not on their own
 * declare an ecosystem. `package.json` without any JS lockfile is
 * implicitly an `npm` project, but we only honor that if no other
 * ecosystem matched first.
 */
function detectEcosystems(worktreeRoot: string): Ecosystem[] {
  const found: Ecosystem[] = [];
  for (const eco of ECOSYSTEMS) {
    const hit = eco.markers.some((m) => existsSync(join(worktreeRoot, m)));
    if (hit) found.push(eco.name);
  }
  // package.json + no JS lockfile → npm fallback. Only add if no JS
  // ecosystem already matched (otherwise we'd double-count and trip
  // fail-closed on a normal pnpm/bun project that also has package.json).
  const hasPackageJson = existsSync(join(worktreeRoot, "package.json"));
  const hasJsEcosystem = found.some((e) => JS_ECOSYSTEMS.has(e));
  if (hasPackageJson && !hasJsEcosystem) found.push("npm");
  return found;
}

function buildSetupFor(ecosystem: Ecosystem, worktreeRoot: string): Setup {
  const def = ECOSYSTEMS.find((e) => e.name === ecosystem);
  // Defensive — ecosystem comes from our own enumeration, so this branch
  // is unreachable in production. Throwing keeps the type narrow.
  if (!def) throw new Error(`unknown ecosystem '${ecosystem}'`);
  return def.build(worktreeRoot);
}

export function detectSetup(worktreeRoot: string): SetupDetection {
  // 1. `package.json#packageManager` wins.
  const declared = readPackageManager(worktreeRoot);
  if (declared) {
    return { setup: buildSetupFor(declared, worktreeRoot) };
  }

  // 2. Marker-file lookup.
  const ecosystems = detectEcosystems(worktreeRoot);
  if (ecosystems.length === 0) return { setup: null };

  // Collapse JS ecosystems (bun/pnpm/yarn/npm). If multiple JS markers
  // are present without a `packageManager` field, the first wins
  // (declaration order in `ECOSYSTEMS`).
  const jsHits = ecosystems.filter((e) => JS_ECOSYSTEMS.has(e));
  const nonJsHits = ecosystems.filter((e) => !JS_ECOSYSTEMS.has(e));
  // Treat all JS as one ecosystem family for fail-closed purposes.
  const families: Ecosystem[] = [];
  if (jsHits.length > 0 && jsHits[0] !== undefined) families.push(jsHits[0]);
  for (const eco of nonJsHits) families.push(eco);

  if (families.length > 1) {
    return { setup: null, multiEcosystem: families };
  }

  const only = families[0];
  if (only === undefined) return { setup: null };
  return { setup: buildSetupFor(only, worktreeRoot) };
}
