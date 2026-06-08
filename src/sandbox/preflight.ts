/**
 * Platform preflight for the sandbox layer. Confirms the host can actually run
 * the sandbox before any pipeline cycle starts: bubblewrap (`bwrap`) on Linux
 * with unprivileged user namespaces usable, `sandbox-exec` on macOS, and an
 * outright refusal on Windows-native (use WSL2).
 *
 * On Linux the cheap static checks (binary present, `unprivileged_userns_clone`
 * flag) are backed by a functional probe that builds and enters a real minimal
 * sandbox — the only signal that catches policy-layer restrictions the static
 * flags can't see, notably Ubuntu 24.04's AppArmor user-namespace rules. That
 * probe ({@link verifySandboxSpawn}) initializes ASRT and then resets it, so it
 * is heavier than a flag read but still a one-shot startup cost. All I/O
 * (platform, command lookup, /proc reads, the sandbox probe) is injectable via
 * {@link PreflightDeps} for deterministic tests.
 */

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { verifySandboxSpawn } from "./verify-spawn.js";

export type PreflightResult = { ok: true } | { ok: false; reason: string; installHint: string };

export interface PreflightDeps {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Returns true when `cmd` is on PATH. Defaults to `command -v` via execSync. */
  hasCommand?: (cmd: string) => boolean;
  /** Reads a file as utf-8; returns null when the file is missing. Defaults to readFileSync. */
  readFile?: (path: string) => string | null;
  /**
   * Functional sandbox self-test: builds a minimal real sandbox and enters it,
   * returning whether that succeeded. Defaults to {@link verifySandboxSpawn}.
   * This is the authoritative Linux check — the static `bwrap`/`userns` probes
   * above it are proxies that can't see policy-layer restrictions (e.g. Ubuntu
   * 24.04's AppArmor user-namespace rules). Injected so unit tests cover the
   * decision logic without spawning a real sandbox.
   */
  verifySandboxSpawn?: () => Promise<boolean>;
}

const defaultHasCommand = (cmd: string): boolean => {
  try {
    execSync(`command -v ${cmd}`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const defaultReadFile = (path: string): string | null => {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
};

export async function sandboxPreflight(deps?: PreflightDeps): Promise<PreflightResult> {
  const platform = deps?.platform ?? process.platform;
  const hasCommand = deps?.hasCommand ?? defaultHasCommand;
  const readFile = deps?.readFile ?? defaultReadFile;
  const probeSandbox = deps?.verifySandboxSpawn ?? verifySandboxSpawn;

  if (platform === "win32") {
    return {
      ok: false,
      reason: "Windows-native is not supported in v1; use WSL2.",
      installHint: "Install WSL2 with a Linux distribution.",
    };
  }

  if (platform === "linux") {
    if (!hasCommand("bwrap")) {
      return {
        ok: false,
        reason: "bwrap not found",
        installHint: "apt install bubblewrap | dnf install bubblewrap | pacman -S bubblewrap",
      };
    }
    const userns = readFile("/proc/sys/kernel/unprivileged_userns_clone");
    if (userns !== null && userns.trim() !== "1") {
      return {
        ok: false,
        reason: "unprivileged user namespaces disabled",
        installHint: "Enable kernel.unprivileged_userns_clone=1, or use macOS.",
      };
    }
    // The static checks above are proxies — they pass on Ubuntu 24.04, whose
    // AppArmor policy lets bwrap make a namespace but strips the capabilities
    // ASRT's seccomp step needs (`unprivileged_userns_clone` is absent there, so
    // we reach here via the `userns === null` path). Functionally verify a real
    // sandbox can be entered; this is the only signal that catches that case.
    if (!(await probeSandbox())) {
      return {
        ok: false,
        reason:
          "bwrap is present but cannot create a usable sandbox (likely the Ubuntu 24.04 AppArmor user-namespace restriction)",
        installHint:
          "Relax the unprivileged-userns restriction — see wiki/sandbox.md (Ubuntu 24.04+ AppArmor user-namespace restriction): the sysctl toggle, or a per-binary AppArmor profile scoped to /usr/bin/bwrap.",
      };
    }
    return { ok: true };
  }

  if (platform === "darwin") {
    if (!hasCommand("sandbox-exec")) {
      return {
        ok: false,
        reason: "sandbox-exec missing (unexpected)",
        installHint: "Verify macOS install.",
      };
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `unsupported platform: ${platform}`,
    installHint: "Linux, WSL2, or macOS only.",
  };
}
