import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_TAG, resolveTagPaths } from "../../../src/persistence/tag-paths.js";

describe("resolveTagPaths", () => {
  const cwd = "/repo";

  test("default tag uses flat root layout", () => {
    const p = resolveTagPaths(cwd, DEFAULT_TAG);
    expect(p.logPath).toBe(join(cwd, "evolving.log.jsonl"));
    expect(p.lockPath).toBe(join(cwd, ".evolving", "lock"));
    expect(p.promptsDir).toBe(join(cwd, ".evolving", "prompts"));
    expect(p.retrospectivesDir).toBe(join(cwd, ".evolving", "retrospectives"));
  });

  test("non-default tag namespaces under .evolving/<tag>/", () => {
    const p = resolveTagPaths(cwd, "perf");
    expect(p.logPath).toBe(join(cwd, ".evolving", "perf", "evolving.log.jsonl"));
    expect(p.lockPath).toBe(join(cwd, ".evolving", "perf", "lock"));
    expect(p.promptsDir).toBe(join(cwd, ".evolving", "perf", "prompts"));
    expect(p.retrospectivesDir).toBe(join(cwd, ".evolving", "perf", "retrospectives"));
  });

  test("DEFAULT_TAG is 'main' per spec §11", () => {
    expect(DEFAULT_TAG).toBe("main");
  });

  test("default vs tagged paths never collide", () => {
    const main = resolveTagPaths(cwd, DEFAULT_TAG);
    const perf = resolveTagPaths(cwd, "perf");
    for (const key of Object.keys(main) as Array<keyof typeof main>) {
      expect(main[key]).not.toBe(perf[key]);
    }
  });
});
