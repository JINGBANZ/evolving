import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSetup } from "../../../src/cli/setup-detect.js";

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "evolving-setup-detect-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("detectSetup", () => {
  test("empty directory — returns null setup, no multiEcosystem", () => {
    withDir((dir) => {
      const r = detectSetup(dir);
      expect(r.setup).toBeNull();
      expect(r.multiEcosystem).toBeUndefined();
    });
  });

  test("package.json#packageManager: bun@1.x wins over package-lock.json", () => {
    withDir((dir) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "x", packageManager: "bun@1.2.3" }),
      );
      writeFileSync(join(dir, "package-lock.json"), "{}");
      writeFileSync(join(dir, "bun.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup).not.toBeNull();
      expect(r.setup?.command).toBe("bun install --frozen-lockfile --ignore-scripts");
      expect(r.setup?.markerFile).toBe("bun.lock");
      expect(r.setup?.installedSentinel).toBe("node_modules");
    });
  });

  test("package.json#packageManager: pnpm@9 → pnpm install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@9.0.0" }));
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("pnpm install --frozen-lockfile --ignore-scripts");
    });
  });

  test("package.json#packageManager: yarn@4 → yarn install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "yarn@4.0.0" }));
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("yarn install --frozen-lockfile --ignore-scripts");
    });
  });

  test("package.json#packageManager: npm@10 → npm install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0" }));
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("npm ci --ignore-scripts");
    });
  });

  test("package.json#packageManager unknown prefix → falls through to lockfile lookup", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "rush@5" }));
      writeFileSync(join(dir, "yarn.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("yarn install --frozen-lockfile --ignore-scripts");
    });
  });

  test("package.json without packageManager and no JS lockfile → npm install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), '{"name":"x"}');
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("npm ci --ignore-scripts");
    });
  });

  test("package.json malformed JSON → falls through to lockfile lookup", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), "{not valid json");
      writeFileSync(join(dir, "pnpm-lock.yaml"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("pnpm install --frozen-lockfile --ignore-scripts");
    });
  });

  test("package.json with non-string packageManager → falls through", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: 42 }));
      const r = detectSetup(dir);
      // package.json without lockfile defaults to npm.
      expect(r.setup?.command).toBe("npm ci --ignore-scripts");
    });
  });

  test("bun.lockb (binary form) is recognized", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "bun.lockb"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("bun install --frozen-lockfile --ignore-scripts");
      expect(r.setup?.markerFile).toBe("bun.lockb");
    });
  });

  test("yarn.lock alone → yarn install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "yarn.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("yarn install --frozen-lockfile --ignore-scripts");
      expect(r.setup?.markerFile).toBe("yarn.lock");
    });
  });

  test("package-lock.json alone → npm install", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "package-lock.json"), "{}");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("npm ci --ignore-scripts");
    });
  });

  test("multiple JS lockfiles (bun + pnpm) without packageManager → first wins (bun)", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "bun.lock"), "");
      writeFileSync(join(dir, "pnpm-lock.yaml"), "");
      const r = detectSetup(dir);
      // JS family collapses; the declaration order in ECOSYSTEMS picks bun.
      expect(r.setup?.command).toBe("bun install --frozen-lockfile --ignore-scripts");
      expect(r.multiEcosystem).toBeUndefined();
    });
  });

  test("poetry — pyproject + poetry.lock detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "poetry.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("poetry install");
      expect(r.setup?.installedSentinel).toBe(".venv");
    });
  });

  test("uv — uv.lock detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "uv.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("uv sync");
    });
  });

  test("pip — requirements.txt detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "requirements.txt"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("pip install -r requirements.txt");
    });
  });

  test("ruby — Gemfile.lock detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "Gemfile.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("bundle install");
      expect(r.setup?.installedSentinel).toBe("vendor/bundle");
    });
  });

  test("go — go.mod detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "go.mod"), "module x");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("go mod download");
    });
  });

  test("rust — Cargo.lock detected", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "Cargo.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup?.command).toBe("cargo fetch");
      expect(r.setup?.installedSentinel).toBe("target");
    });
  });

  test("multi-ecosystem (bun + python) — fail-closed with detected list", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "bun.lock"), "");
      writeFileSync(join(dir, "requirements.txt"), "");
      const r = detectSetup(dir);
      expect(r.setup).toBeNull();
      expect(r.multiEcosystem).toEqual(["bun", "pip"]);
    });
  });

  test("multi-ecosystem (poetry + ruby) — fail-closed", () => {
    withDir((dir) => {
      writeFileSync(join(dir, "poetry.lock"), "");
      writeFileSync(join(dir, "Gemfile.lock"), "");
      const r = detectSetup(dir);
      expect(r.setup).toBeNull();
      expect(r.multiEcosystem).toEqual(["poetry", "ruby"]);
    });
  });
});
