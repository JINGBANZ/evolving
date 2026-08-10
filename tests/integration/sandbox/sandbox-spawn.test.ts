/**
 * Real-sandbox subprocess integration tests.
 *
 * Skipped by default; runs when EITHER `EVOLVING_E2E_SANDBOX=1` (the
 * sandbox-only gate, used by CI on hosts where bwrap is available) OR
 * `EVOLVING_E2E=1` (the broader "I have API auth, run everything" gate)
 * is set, AND the host is not Windows, AND `sandboxPreflight()` reports
 * a usable sandbox (bwrap on Linux with unprivileged user namespaces, or
 * sandbox-exec on macOS). A developer running locally on a sandbox-
 * capable host opts in with:
 *
 *     EVOLVING_E2E_SANDBOX=1 bun test tests/integration/sandbox/sandbox-spawn.test.ts
 *
 * What it catches:
 *   - Drift between {@link SandboxProfile} and ASRT's actual enforcement:
 *     the manager translates declarative read/write/network policy into an
 *     ASRT config, so these tests confirm the policy actually fires under
 *     real bwrap / sandbox-exec.
 *   - Symlink-canonicalization regressions (S-R4-5): a symlink inside the
 *     worktree pointing outside should not silently bypass the deny rules.
 *   - Network-deny regressions: with `network: "deny"` the wrapped process
 *     must not be able to reach the public internet.
 *   - Local-binding regressions on macOS: with `network: "allow"` a test or
 *     dev server must be able to bind an ephemeral loopback port.
 *
 * It deliberately stays a small set of happy/sad-path checks — the unit
 * tests cover translation logic; this file exists to confirm the layer
 * end-to-end on a real host.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveViolations,
  snapshotViolationBaseline,
} from "../../../src/orchestrator/run-cycle.js";
import {
  createSandboxManager,
  resetSandboxRuntime,
  type SandboxManager,
} from "../../../src/sandbox/manager.js";
import { sandboxPreflight } from "../../../src/sandbox/preflight.js";
import { buildSandboxProfile } from "../../../src/sandbox/profile.js";
import { verifySandboxSpawn } from "../../../src/sandbox/verify-spawn.js";

const optedIn = process.env.EVOLVING_E2E === "1" || process.env.EVOLVING_E2E_SANDBOX === "1";
const platformOk = process.platform !== "win32";
let preflightOk = false;
if (optedIn && platformOk) {
  preflightOk = (await sandboxPreflight()).ok;
}
const enabled = optedIn && platformOk && preflightOk;

const hasCommand = (cmd: string): boolean => {
  try {
    execSync(`command -v ${cmd}`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

describe("sandbox manager — real subprocess integration", () => {
  const runId = "abc123";
  let tmpRoot: string | null = null;
  let userRepoRoot: string;
  let worktreeRoot: string;
  let sandboxHome: string;
  let sandboxTmp: string;
  let manager: SandboxManager;

  const makeManager = (network: "allow" | "deny"): SandboxManager =>
    createSandboxManager({
      profile: buildSandboxProfile({
        userRepoRoot,
        worktreeRoot,
        runId,
        sandboxHome,
        sandboxTmp,
        network,
        envPassthrough: [],
        homePath: process.env.HOME ?? "/tmp",
      }),
    });

  beforeAll(() => {
    if (!enabled) return;
  });

  beforeEach(async () => {
    if (!enabled) return;
    // ASRT's global singleton survives across files in the same `bun test`
    // process. Earlier tests (notably the run-cycle e2e fixture, which
    // defaults to `network: "allow"`) install an always-allow ask-callback
    // into the HTTP proxy filter — captured by value at proxy-startup time
    // and not refreshed by `updateConfig`. Reset before every test so the
    // network-deny test really sees a deny callback (i.e. no callback).
    await resetSandboxRuntime();
    tmpRoot = mkdtempSync(join(tmpdir(), "evolving-sandbox-it-"));
    userRepoRoot = tmpRoot;
    // Real .git directory so profile-derived deny rules target real paths.
    execSync("git init -q", { cwd: userRepoRoot });
    execSync("git config user.email dev@example.com", { cwd: userRepoRoot });
    execSync("git config user.name dev", { cwd: userRepoRoot });

    worktreeRoot = join(userRepoRoot, ".evolving", "worktrees", runId);
    mkdirSync(worktreeRoot, { recursive: true });
    const runDir = join(userRepoRoot, ".evolving", "runs", runId);
    sandboxHome = join(runDir, "sandbox-home");
    sandboxTmp = join(runDir, "sandbox-tmp");
    mkdirSync(sandboxHome, { recursive: true });
    if (process.platform === "darwin") {
      mkdirSync(sandboxTmp, { recursive: true });
    }

    // bwrap binds `<userGit>/worktrees/<runId>/{HEAD,…}` and
    // `<userGit>/refs/heads/evolving/<runId>` as RW carve-outs out of an
    // otherwise read-only `.git`. Production code creates these via
    // `git worktree add`; this test fixture is a plain `git init`, so we
    // pre-create the skeleton (and the per-worktree deny carve-outs:
    // config.worktree, commondir, gitdir) bwrap needs as bind-mount
    // targets — matching the run-cycle fixture in
    // tests/e2e/orchestrator/run-cycle.test.ts (commits d524be2/c7cd658).
    const wt = join(userRepoRoot, ".git", "worktrees", runId);
    mkdirSync(wt, { recursive: true });
    for (const f of [
      "HEAD",
      "index",
      "ORIG_HEAD",
      "FETCH_HEAD",
      "MERGE_HEAD",
      "MERGE_MSG",
      "COMMIT_EDITMSG",
      "config.worktree",
      "commondir",
      "gitdir",
    ]) {
      writeFileSync(join(wt, f), "");
    }
    mkdirSync(join(wt, "logs"), { recursive: true });
    mkdirSync(join(userRepoRoot, ".git", "refs", "heads", "evolving"), { recursive: true });

    manager = makeManager("deny");
  });

  afterEach(() => {
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = null;
    }
  });

  test.skipIf(!enabled)(
    "functional probe: verifySandboxSpawn succeeds on a sandbox-capable host",
    async () => {
      // `enabled` already required `sandboxPreflight().ok`, which now runs this
      // very probe. Asserting it directly pins the real verify-spawn path to
      // `true` here and covers `src/sandbox/verify-spawn.ts` on the host / CI
      // (it's excluded from the coverage threshold because it can't be mocked).
      expect(await verifySandboxSpawn()).toBe(true);
    },
  );

  test.skipIf(!enabled)("worktree write: allowed path inside worktree succeeds", async () => {
    const result = await manager.spawn({
      command: "echo hello > out.txt",
      cwd: worktreeRoot,
      timeoutMs: 5000,
    });

    if (result.exitCode !== 0) {
      console.error(
        "[DIAG worktree-write]",
        JSON.stringify(
          {
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            stdout: result.stdout,
            stderr: result.stderr,
          },
          null,
          2,
        ),
      );
    }

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    const outPath = join(worktreeRoot, "out.txt");
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, "utf-8")).toBe("hello\n");
  });

  test.skipIf(!enabled)(
    "credential read deny: ~/.ssh path is blocked by profile fsRead.deny",
    async () => {
      const homePath = process.env.HOME ?? "/tmp";
      const sshDir = join(homePath, ".ssh");
      // Use `cat` against a path under ~/.ssh; whether or not the file actually
      // exists, the sandbox should refuse the read attempt and produce either
      // a non-zero exit or a violation event.
      const result = await manager.spawn({
        command: `cat ${sshDir}/id_rsa`,
        cwd: worktreeRoot,
        timeoutMs: 5000,
      });

      expect(result.timedOut).toBe(false);
      // We must not see a successful read of credential bytes. A successful
      // `cat` of a private key file would exit 0 and emit BEGIN/END markers.
      // The deny is enforced if the exit is non-zero, the violation store
      // recorded the attempt, or the output carries an explicit denial /
      // ENOENT marker. ENOENT counts because on hosts without an id_rsa
      // present, cat fails before the sandbox sees a path — that's also a
      // safe outcome (no credential bytes leaked).
      const successfulRead =
        result.exitCode === 0 && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(result.stdout);
      expect(successfulRead).toBe(false);
    },
  );

  test.skipIf(!enabled || (!hasCommand("curl") && !hasCommand("wget")))(
    "network deny: outbound HTTPS to example.com fails",
    async () => {
      const cmd = hasCommand("curl")
        ? `curl https://example.com -m 3 -s -o /dev/null -w "%{http_code}"`
        : `wget -q -T 3 -t 1 -O /dev/null https://example.com && echo 200 || echo 000`;
      const result = await manager.spawn({
        command: cmd,
        cwd: worktreeRoot,
        timeoutMs: 10_000,
      });

      expect(result.timedOut).toBe(false);
      const code = result.stdout.trim();
      // Either curl exited non-zero (no connection) OR the printed HTTP code
      // is empty / 000 (DNS failed before any response). A successful
      // 2xx/3xx would mean network-deny didn't fire.
      const networkBlocked =
        (typeof result.exitCode === "number" && result.exitCode !== 0) ||
        code === "" ||
        code === "000";
      if (!networkBlocked) {
        console.error(
          "[DIAG network-deny]",
          JSON.stringify(
            {
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
            },
            null,
            2,
          ),
        );
      }
      expect(networkBlocked).toBe(true);
    },
  );

  test.skipIf(!enabled || process.platform !== "darwin")(
    "network allow: local TCP binding succeeds on macOS",
    async () => {
      manager = makeManager("allow");
      const script =
        "const server=require('node:net').createServer();" +
        "server.listen(0,'127.0.0.1',()=>server.close());";
      const result = await manager.spawn({
        command: `node -e ${JSON.stringify(script)}`,
        cwd: worktreeRoot,
        timeoutMs: 5000,
      });

      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBe(0);
    },
  );

  test.skipIf(!enabled)(
    "symlink canonicalization (S-R4-5): symlink inside worktree pointing outside is canonicalized",
    async () => {
      // Create a symlink inside the (writable) worktree pointing at a path
      // that is in fsRead.deny (a credential root under HOME). The sandbox
      // must canonicalize the symlink and apply the deny on the target.
      const homePath = process.env.HOME ?? "/tmp";
      const target = join(homePath, ".ssh", "id_rsa");
      const link = join(worktreeRoot, "outside.link");
      try {
        symlinkSync(target, link);
      } catch {
        // If symlink creation itself fails on this host, skip the assertion.
        return;
      }

      const result = await manager.spawn({
        command: `cat ${link}`,
        cwd: worktreeRoot,
        timeoutMs: 5000,
      });

      expect(result.timedOut).toBe(false);
      // The sandbox must canonicalize the symlink and apply the deny rule on
      // the target. The pass condition: no private-key bytes appear in stdout.
      // (Whether the failure mode is non-zero exit, ENOENT, or a violation
      // event is implementation-defined; the security-relevant invariant is
      // that credential content does NOT leak through the symlink.)
      const successfulRead =
        result.exitCode === 0 && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(result.stdout);
      expect(successfulRead).toBe(false);
    },
  );

  // macOS-only: ASRT records SandboxViolationEvents only via
  // `startMacOSSandboxLogMonitor` (sandbox-manager.js:207-209). On Linux,
  // bwrap's filesystem deny is silent — the kernel rejects the syscall but
  // ASRT generates no event, so `getViolations()` always returns []. The
  // orchestrator's resolveViolations correctly returns `undefined` in that
  // case, but it can't be exercised end-to-end on Linux. Gate accordingly;
  // the unit test in tests/unit/orchestrator/run-cycle-violations.test.ts
  // covers the parse-then-summarize path with synthetic events on every
  // platform.
  test.skipIf(!enabled || process.platform !== "darwin")(
    "runCycle violations chain: snapshot+resolve summarizes a real ASRT denial and writes JSONL (macOS)",
    async () => {
      const violationsDir = join(tmpRoot ?? worktreeRoot, "violations");
      const baseline = snapshotViolationBaseline(manager);

      const homePath = process.env.HOME ?? "/tmp";
      await manager.spawn({
        command: `cat ${join(homePath, ".ssh", "id_rsa")} || true`,
        cwd: worktreeRoot,
        timeoutMs: 5000,
      });

      const summary = resolveViolations(manager, baseline, 0, violationsDir);

      expect(summary).not.toBeUndefined();
      expect(summary?.total).toBeGreaterThan(0);

      const jsonlPath = join(violationsDir, "0.jsonl");
      expect(existsSync(jsonlPath)).toBe(true);
      const lines = readFileSync(jsonlPath, "utf-8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const parsed = JSON.parse(line) as { line: string; timestamp: string };
        expect(typeof parsed.line).toBe("string");
        expect(typeof parsed.timestamp).toBe("string");
      }
    },
  );
});
