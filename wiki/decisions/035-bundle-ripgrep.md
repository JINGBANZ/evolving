# 035. Bundle ripgrep instead of requiring a host installation

**Status:** accepted

## Context

ASRT requires a `ripgrep` executable. On Linux it searches writable trees for mandatory
deny paths before building the bwrap profile; on macOS ASRT still checks the executable
even though Seatbelt represents the same globs without running it. Forwarding that
transitive requirement to users made an otherwise valid `npm install -g evolving` fail
during the first sandboxed setup command.

`rg` operates on filesystem paths and text, not project-language semantics. One binary
therefore works for every repository Evolving supports; the only variation is the host OS
and CPU architecture.

## Decision

Pin `@vscode/ripgrep` as a production dependency and pass its exported absolute `rgPath`
to ASRT as `ripgrep.command`. Its platform-specific optional dependencies select the native
binary during the normal Evolving install, with no postinstall download or runtime network
request. Keep unavoidable OS sandbox facilities (`bwrap` on Linux and built-in
`sandbox-exec` on macOS) as host prerequisites.

## Alternatives considered

- **Keep `rg` as a documented system prerequisite.** Rejected: it leaks an internal
  sandbox implementation detail and violates the expectation that installing the CLI
  installs ordinary executable dependencies.
- **Run Homebrew, apt, or another system package manager from install/init.** Rejected:
  package-manager choice, privileges, and host mutation belong to the user; lifecycle
  scripts must not silently modify the operating system.
- **Reimplement the required `rg` behavior in JavaScript or a compatibility shim.**
  Rejected: ASRT's deny-path discovery is security-sensitive, and maintaining a partial
  command-line emulation creates unnecessary drift from the executable ASRT expects.

## Consequences

- A standard Evolving install works without a system-wide `rg`, regardless of the target
  project's ecosystem or the user's `PATH`.
- The install includes one native binary for the current platform (roughly a few megabytes).
- Installs that deliberately omit optional dependencies are unsupported because the
  platform package contains the executable.
- Ripgrep upgrades are explicit lockfile changes and should be reviewed like ASRT upgrades.
