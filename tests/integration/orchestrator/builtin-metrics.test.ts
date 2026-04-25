import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBuiltinLoc } from "../../../src/orchestrator/builtin-metrics.js";

interface FakeBin {
  name: "tokei" | "cloc";
  /** Shell script body (stdin/stdout, sh -c). */
  body: string;
}

/**
 * Stage a temp dir of fake binaries (executable shell scripts) and
 * return a PATH that contains only that dir, so child_process.spawn
 * resolves the program from there. Anything not staged is unfindable.
 */
function withFakeBins(bins: FakeBin[], fn: (env: NodeJS.ProcessEnv) => Promise<void>) {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-builtin-loc-bin-"));
    try {
      for (const bin of bins) {
        const path = join(dir, bin.name);
        writeFileSync(path, `#!/bin/sh\n${bin.body}\n`);
        chmodSync(path, 0o755);
      }
      // Isolate PATH so anything not staged here is genuinely missing.
      await fn({ PATH: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function withTempCwd(fn: (cwd: string) => Promise<void>) {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), "evolving-builtin-loc-cwd-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe("runBuiltinLoc", () => {
  test("returns tokei value when tokei is on PATH", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins(
        [{ name: "tokei", body: 'echo \'{"Total":{"code":1234}}\'' }],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          expect(result).toEqual({ value: 1234, source: "tokei" });
        },
      );
    });
  });

  test("falls back to cloc when tokei is missing", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins(
        [{ name: "cloc", body: 'echo \'{"SUM":{"code":4321}}\'' }],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          expect(result).toEqual({ value: 4321, source: "cloc" });
        },
      );
    });
  });

  test("falls back to cloc when tokei exits non-zero", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins(
        [
          { name: "tokei", body: "exit 1" },
          { name: "cloc", body: 'echo \'{"SUM":{"code":50}}\'' },
        ],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          expect(result).toEqual({ value: 50, source: "cloc" });
        },
      );
    });
  });

  test("falls back to cloc when tokei prints invalid JSON", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins(
        [
          { name: "tokei", body: "echo not-json" },
          { name: "cloc", body: 'echo \'{"SUM":{"code":99}}\'' },
        ],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          expect(result).toEqual({ value: 99, source: "cloc" });
        },
      );
    });
  });

  test("source: null when neither tool is on PATH", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: null });
      });
    });
  });

  test("source identifies tokei as the failing tool when only tokei is on PATH but unusable", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([{ name: "tokei", body: "echo not-json" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: "tokei" });
      });
    });
  });

  test("source identifies cloc as the failing tool when only cloc is on PATH but unusable", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([{ name: "cloc", body: "echo {}" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: "cloc" });
      });
    });
  });

  test("treats Total.code as null when the field is non-numeric", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins(
        [{ name: "tokei", body: 'echo \'{"Total":{"code":"1234"}}\'' }],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          // tokei produced parseable JSON but the value is a string — treat as unusable.
          // The fallback to cloc is not attempted because tokei was on PATH and exited 0.
          expect(result).toEqual({ value: null, source: "tokei" });
        },
      );
    });
  });

  test("treats missing Total.code as null", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([{ name: "tokei", body: "echo '{\"Total\":{}}'" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: "tokei" });
      });
    });
  });

  test("treats missing SUM.code as null in cloc output", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([{ name: "cloc", body: "echo '{\"header\":{}}'" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: "cloc" });
      });
    });
  });

  test("treats invalid JSON from cloc as null", async () => {
    await withTempCwd(async (cwd) => {
      await withFakeBins([{ name: "cloc", body: "echo not-json-either" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env });
        expect(result).toEqual({ value: null, source: "cloc" });
      });
    });
  });

  test("times out a hanging tokei without crashing", async () => {
    await withTempCwd(async (cwd) => {
      // `read` is a sh builtin that blocks on the still-open stdin pipe spawn
      // gives us — a portable hang that doesn't depend on `sleep` being on the
      // isolated PATH. (The previous `sleep 60` raced: on Linux CI sh exited
      // in <100ms with "sleep: command not found", the close event won, and
      // the timer callback was never covered.)
      await withFakeBins([{ name: "tokei", body: "read line" }], async (env) => {
        const result = await runBuiltinLoc({ cwd, env, timeoutMs: 100 });
        expect(result).toEqual({ value: null, source: "tokei" });
      });
    });
  });

  test("scans the supplied cwd, not the current working directory", async () => {
    await withTempCwd(async (cwd) => {
      // Fake tokei verifies its invocation directory is `cwd` by writing it and aborting.
      const marker = join(cwd, "marker");
      await withFakeBins(
        [
          {
            name: "tokei",
            body: `pwd > "${marker}"\necho '{"Total":{"code":7}}'`,
          },
        ],
        async (env) => {
          const result = await runBuiltinLoc({ cwd, env });
          expect(result.value).toBe(7);
          // realpath-ish: macOS `pwd` may resolve symlinks. Just check the marker exists.
          const { readFileSync, existsSync } = await import("node:fs");
          expect(existsSync(marker)).toBe(true);
          expect(readFileSync(marker, "utf8").trim()).toContain(
            // /private/var on darwin, /tmp on linux — match the leaf dir name.
            cwd.split("/").pop() ?? "",
          );
        },
      );
    });
  });
});
