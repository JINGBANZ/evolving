# Security policy

`evolving` runs LLM-generated code autonomously, shells out to external CLIs (`claude`, `codex`, `git`), and ships its own kernel-level sandbox. The blast radius of a bug in any of those layers is real, so we take security reports seriously.

## Supported versions

We are in early pre-1.0 development. Security fixes ship on the latest minor release line only.

| Version | Supported |
| --- | --- |
| 0.1.x   | Yes |
| < 0.1   | No (name-reservation releases; please upgrade) |

## Reporting a vulnerability

**Please do not file security issues as public GitHub issues, pull requests, or discussions.**

Use GitHub's private vulnerability reporting:

1. Go to the repo's [Security tab](https://github.com/JINGBANZ/evolving/security).
2. Click **Report a vulnerability**.
3. Fill in the form. The maintainers receive a private notification.

If the Security tab is unavailable or you prefer email, contact the maintainer at the address listed in `package.json`'s `author` field.

### What to include

- A description of the issue and its impact (what an attacker can do).
- Steps to reproduce, including the version (`evolving --version`), backend (`claude-code` / `codex`), and platform (Linux + bubblewrap version, or macOS version).
- Relevant excerpts from `.evolving/runs/<runId>/log.jsonl` if reproduction involves a run.
- For sandbox bypasses: the deny rule you expected to fire and the observed allowed behavior.

### Response expectations

- **Acknowledgment:** within 3 business days.
- **Initial assessment:** within 7 business days — we'll confirm whether we consider it in-scope and propose a fix timeline.
- **Coordinated disclosure:** we'll work with you on a disclosure date once a fix is ready. Default is 90 days from initial report, or sooner if a fix ships first.
- **Credit:** we're happy to credit reporters in the release notes. Tell us how you'd like to be named (or to remain anonymous).

## Scope

In scope:

- **Sandbox escapes.** Any agent subprocess gaining filesystem write access outside its run's worktree, reading paths covered by `denyRead`, or reaching network destinations outside `runtime.allowedDomains` despite the sandbox policy. Includes both Linux (bubblewrap) and macOS (`sandbox-exec`) paths.
- **Credential exposure.** Orchestrator-side API keys or subscription tokens leaking into the sandbox environment, into log output, or into git history. The contract is that `.env` contents never reach the sandbox env.
- **Worktree containment failures.** A run modifying the user's main worktree, the user's git config, or paths outside the per-run `evolving/<runId>` branch and its worktree.
- **Privilege escalation via the CLI surface.** Any `evolving` subcommand performing destructive git operations (force-push, branch deletion, history rewrite) outside the explicit, documented surface.
- **Supply-chain integrity.** Issues with the published npm package: shipped contents differing from the tagged source, missing provenance, or bundled dependencies with known critical CVEs.

Out of scope:

- **Vulnerabilities in upstream tools** — the `claude` CLI, the `codex` CLI, bubblewrap, ripgrep, Node.js, Bun. Report those to the respective projects.
- **Bugs in user-supplied code being evolved.** The agents may write insecure code; that's the user's responsibility to review. We don't claim the Worker produces secure output, only that its output is sandboxed during evaluation and gated by the Gatekeeper before any commit lands.
- **Denial of service via prompt content.** The loop is user-initiated; a goal that causes infinite cycles or excessive token spend is a usability issue, not a security issue. (We do welcome bug reports for these — just file them publicly.)
- **Issues that require already having local user code execution.** If the attacker can run arbitrary code as the user invoking `evolving`, they don't need a vulnerability in evolving.
- **Social engineering against the maintainer.**

## A note on agent output

The agents can and do write code that is wrong, insecure, or both. The safety model bounds *what an agent can touch at runtime*, not *what it might attempt to do given the chance*. Cycles are observed inside the sandbox; kept commits are still produced by an LLM and merit human review before they reach production. Treat `evolving` like any other code-generation tool: useful, fast, and not a substitute for reading what it wrote.
