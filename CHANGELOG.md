# Changelog

## [0.2.0](https://github.com/JINGBANZ/evolving/compare/v0.1.2...v0.2.0) (2026-08-10)


### ⚠ BREAKING CHANGES

* `runtime.backend = "ai-sdk"` is no longer a valid config value. A config pinned to it now fails schema validation with a clear error instead of running an un-sandboxed, tool-less session. No migration shim — the backend was never surfaced in `evolving init`.

### Features

* **dashboard:** live browser view of a run's cycle log ([#47](https://github.com/JINGBANZ/evolving/issues/47)) ([5ebc37b](https://github.com/JINGBANZ/evolving/commit/5ebc37be71c3122639cbf45695fa33ba08874824))
* **init:** make goal + test command agent-driven ([#44](https://github.com/JINGBANZ/evolving/issues/44)) ([33607e3](https://github.com/JINGBANZ/evolving/commit/33607e337367b3f7d0bdd89c05a773d45a94c10a))


### Bug Fixes

* **sandbox:** allow local listeners in network allow mode ([#54](https://github.com/JINGBANZ/evolving/issues/54)) ([fcdbb9c](https://github.com/JINGBANZ/evolving/commit/fcdbb9c3ff174ab061d9be9c9fa8a955f202279e))
* **sandbox:** bundle ripgrep dependency ([#53](https://github.com/JINGBANZ/evolving/issues/53)) ([6eb6537](https://github.com/JINGBANZ/evolving/commit/6eb6537ac1e387d19059b5b2717547651a197a0b))
* **sandbox:** force TMPDIR to the sandbox-private tmp on all platforms ([#50](https://github.com/JINGBANZ/evolving/issues/50)) ([3edb9fa](https://github.com/JINGBANZ/evolving/commit/3edb9fa6b9d1808caaac1153f2eba87399402b3b))
* **sandbox:** functionally probe the sandbox in preflight ([#46](https://github.com/JINGBANZ/evolving/issues/46)) ([0f68b7f](https://github.com/JINGBANZ/evolving/commit/0f68b7f079fd5bc8403b8b03cddea7917d1dbfc8))


### Code Refactoring

* remove the ai-sdk runtime backend ([#49](https://github.com/JINGBANZ/evolving/issues/49)) ([34dbac5](https://github.com/JINGBANZ/evolving/commit/34dbac55e378deb07a92f7a48496b2a37d136df6))

## [0.1.2](https://github.com/JINGBANZ/evolving/compare/v0.1.1...v0.1.2) (2026-06-05)


### Features

* **cli:** show discard phase/code/reason in the live cycle summary ([0d3701c](https://github.com/JINGBANZ/evolving/commit/0d3701ca81dc2d1a90360775a2cd2a19dc91e3ba))


### Bug Fixes

* **codex:** close child stdin so codex exec doesn't block on EOF ([f3751af](https://github.com/JINGBANZ/evolving/commit/f3751af3e1c24cee2a94951e355053dae065fedf))

## [0.1.1](https://github.com/JINGBANZ/evolving/compare/v0.1.0...v0.1.1) (2026-06-04)


### Features

* **cli:** show activity-line paths relative to the working dir ([#27](https://github.com/JINGBANZ/evolving/issues/27)) ([93b5522](https://github.com/JINGBANZ/evolving/commit/93b55220004b54d369faec211e59d2f9257a3aca))
* **codex:** make runtime.model optional, falling back to codex's default ([f99b147](https://github.com/JINGBANZ/evolving/commit/f99b147e1e8f0f22f08d14a87e4cb30bc0223475))


### Bug Fixes

* reject empty testFilePatterns and use dir-containment for violation paths ([#26](https://github.com/JINGBANZ/evolving/issues/26)) ([5c04b31](https://github.com/JINGBANZ/evolving/commit/5c04b310c9e6baead660a648643375f0e1bfcc29))
