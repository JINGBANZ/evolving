/**
 * Platform preflight for the sandbox layer. Confirms the host can actually run
 * the sandbox before any pipeline cycle starts: bubblewrap (`bwrap`) on Linux
 * with unprivileged user namespaces enabled, `sandbox-exec` on macOS, and an
 * outright refusal on Windows-native (use WSL2). Pure host-capability check —
 * no profile or ASRT initialization — so it can run cheaply at startup. All
 * I/O (platform, command lookup, /proc reads) is injectable via {@link
 * PreflightDeps} for deterministic tests.
 */

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type PreflightResult = { ok: true } | { ok: false; reason: string; installHint: string };

export interface PreflightDeps {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Returns true when `cmd` is on PATH. Defaults to `command -v` via execSync. */
  hasCommand?: (cmd: string) => boolean;
  /** Reads a file as utf-8; returns null when the file is missing. Defaults to readFileSync. */
  readFile?: (path: string) => string | null;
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
    // userns === null: file missing on newer kernels — userns unconditional. proceed.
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
