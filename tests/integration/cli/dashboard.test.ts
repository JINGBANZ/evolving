import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardCommand } from "../../../src/cli/dashboard.js";
import type { DashboardServer, DashboardServerOptions } from "../../../src/dashboard/server.js";
import { resolveRunPaths } from "../../../src/persistence/run-paths.js";

function withTempDir(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "evolving-dashboard-"));
  return fn(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

function captureIO() {
  const lines: string[] = [];
  return { io: { print: (l: string) => lines.push(l) }, lines };
}

/** A startServer stub that records its options and never binds a real socket. */
function fakeServer() {
  let closed = false;
  const calls: DashboardServerOptions[] = [];
  const server: DashboardServer = {
    port: 4317,
    close: async () => {
      closed = true;
    },
  };
  return {
    calls,
    wasClosed: () => closed,
    startServer: async (opts: DashboardServerOptions) => {
      calls.push(opts);
      return server;
    },
    // Inject a waiter that returns at once so the command doesn't block on signals.
    waitForShutdown: async (s: DashboardServer) => {
      await s.close();
    },
  };
}

describe("dashboardCommand", () => {
  test("resolves the single run, tails its log file, and prints the SSH tunnel hint", async () => {
    await withTempDir(async (cwd) => {
      const paths = resolveRunPaths(cwd, "deadbeef");
      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(paths.logFile, "");

      const { io, lines } = captureIO();
      const fake = fakeServer();
      const r = await dashboardCommand({ cwd }, io, fake);

      expect(r.kind).toBe("ok");
      expect(fake.calls[0].logFile).toBe(paths.logFile);
      expect(fake.calls[0].host).toBe("127.0.0.1");
      expect(fake.wasClosed()).toBe(true);
      const out = lines.join("\n");
      expect(out).toContain("dashboard live for run deadbeef");
      expect(out).toContain("ssh -N -L 4317:localhost:4317");
    });
  });

  test("honors --port and --host, omitting the tunnel hint for a non-loopback bind", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(resolveRunPaths(cwd, "deadbeef").runDir, { recursive: true });

      const { io, lines } = captureIO();
      const fake = fakeServer();
      await dashboardCommand({ cwd, port: 8080, host: "0.0.0.0" }, io, fake);

      expect(fake.calls[0].port).toBe(8080);
      expect(fake.calls[0].host).toBe("0.0.0.0");
      expect(lines.join("\n")).not.toContain("ssh -N -L");
    });
  });

  test("returns run-not-found for an unknown --run", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(resolveRunPaths(cwd, "abcdef02").runDir, { recursive: true });
      const { io } = captureIO();
      const r = await dashboardCommand({ cwd, run: "deadbeef" }, io, fakeServer());
      expect(r.kind).toBe("run-not-found");
    });
  });

  test("returns run-ambiguous when multiple runs exist and prints the choices", async () => {
    await withTempDir(async (cwd) => {
      mkdirSync(resolveRunPaths(cwd, "11111111").runDir, { recursive: true });
      mkdirSync(resolveRunPaths(cwd, "22222222").runDir, { recursive: true });
      const { io, lines } = captureIO();
      const r = await dashboardCommand({ cwd }, io, fakeServer());
      expect(r.kind).toBe("run-ambiguous");
      expect(lines.join("\n")).toContain("11111111");
    });
  });
});
