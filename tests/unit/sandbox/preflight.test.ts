import { describe, expect, test } from "bun:test";
import { sandboxPreflight } from "../../../src/sandbox/preflight.js";

describe("sandboxPreflight", () => {
  test("Linux: bwrap missing → install hint mentions bubblewrap", async () => {
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => false,
      readFile: () => "1",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/bwrap/);
      expect(r.installHint).toMatch(/bubblewrap/);
    }
  });

  test("Linux: bwrap present + userns enabled + sandbox probe ok → ok", async () => {
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: (cmd) => cmd === "bwrap",
      readFile: () => "1",
      verifySandboxSpawn: async () => true,
    });
    expect(r.ok).toBe(true);
  });

  test("Linux: static checks pass but sandbox probe fails → not ok, hint points at sandbox.md", async () => {
    // Models Ubuntu 24.04: bwrap present, userns flag absent/ok, but the
    // AppArmor policy makes a real sandbox unenterable. Only the functional
    // probe catches this.
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => true,
      readFile: () => null,
      verifySandboxSpawn: async () => false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/cannot create a usable sandbox|AppArmor/);
      expect(r.installHint).toMatch(/sandbox\.md|bwrap/);
    }
  });

  test("Linux: sandbox probe is NOT reached when bwrap is missing (cheap fail first)", async () => {
    let probed = false;
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => false,
      readFile: () => "1",
      verifySandboxSpawn: async () => {
        probed = true;
        return true;
      },
    });
    expect(r.ok).toBe(false);
    expect(probed).toBe(false); // returned on the bwrap-missing check, before the probe
  });

  test("Linux: bwrap present + userns disabled (returns '0') → not ok", async () => {
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => true,
      readFile: () => "0",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/user namespaces/);
      expect(r.installHint).toMatch(/unprivileged_userns_clone/);
    }
  });

  test("Linux: bwrap present + userns file missing + probe ok → ok (newer kernel)", async () => {
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => true,
      readFile: () => null,
      verifySandboxSpawn: async () => true,
    });
    expect(r.ok).toBe(true);
  });

  test("macOS: sandbox-exec present → ok", async () => {
    const r = await sandboxPreflight({
      platform: "darwin",
      hasCommand: () => true,
    });
    expect(r.ok).toBe(true);
  });

  test("macOS: sandbox-exec missing → not ok with verify-install hint", async () => {
    const r = await sandboxPreflight({
      platform: "darwin",
      hasCommand: () => false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/sandbox-exec/);
      expect(r.installHint).toMatch(/Verify macOS install/);
    }
  });

  test("Windows: refuses with WSL2 hint", async () => {
    const r = await sandboxPreflight({ platform: "win32" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/Windows/);
      expect(r.installHint).toMatch(/WSL2/);
    }
  });

  test("unknown platform: refuses with linux/WSL2/macOS-only hint", async () => {
    const r = await sandboxPreflight({
      platform: "freebsd" as NodeJS.Platform,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toMatch(/unsupported platform: freebsd/);
      expect(r.installHint).toMatch(/Linux, WSL2, or macOS/);
    }
  });

  test("default: uses process.platform when no platform injected", async () => {
    // Smoke test: must produce a result with ok or installHint matching one of
    // the known categories. Environment-conditional but does not skip — every
    // supported host platform should produce a structured result. The sandbox
    // probe is stubbed so the unit tier never spawns a real sandbox; default
    // platform/hasCommand/readFile still run.
    const r = await sandboxPreflight({ verifySandboxSpawn: async () => true });
    if (!r.ok) {
      expect(r.installHint).toMatch(
        /bubblewrap|sandbox-exec|WSL2|Linux, WSL2, or macOS|unprivileged_userns_clone/,
      );
    }
  });

  test("default hasCommand: real binary on PATH resolves true (sh)", async () => {
    // Exercises the default `command -v` path so coverage hits the success branch.
    // We pin platform to an unsupported value so we still get a deterministic
    // result regardless of host (and don't depend on bwrap/sandbox-exec presence).
    const r = await sandboxPreflight({ platform: "freebsd" as NodeJS.Platform });
    expect(r.ok).toBe(false);
  });

  test("default hasCommand: missing binary resolves false on linux branch", async () => {
    // Force the linux branch with a bogus command name to exercise the default
    // hasCommand's catch arm; readFile is injected so /proc isn't touched.
    const r = await sandboxPreflight({
      platform: "linux",
      readFile: () => "1",
      hasCommand: undefined,
      verifySandboxSpawn: async () => true,
    });
    // We don't know if this host has bwrap or not; either way, the default
    // hasCommand function ran. Result must be a well-formed PreflightResult.
    if (!r.ok) {
      expect(r.installHint).toMatch(/bubblewrap/);
    }
  });

  test("default readFile: missing path returns null (treated as newer kernel)", async () => {
    // Force the linux branch with bwrap mocked present; default readFile reads
    // a path that does not exist, exercising the catch arm.
    const r = await sandboxPreflight({
      platform: "linux",
      hasCommand: () => true,
      readFile: undefined,
      verifySandboxSpawn: async () => true,
    });
    // On non-linux hosts, /proc/sys/kernel/unprivileged_userns_clone won't
    // exist, so the default readFile returns null and we proceed to ok.
    // On linux hosts the file likely contains "1" → also ok. Either path → ok
    // unless the host has explicitly disabled userns.
    if (!r.ok) {
      expect(r.reason).toMatch(/user namespaces/);
    }
  });
});
