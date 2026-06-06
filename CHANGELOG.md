# Changelog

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
