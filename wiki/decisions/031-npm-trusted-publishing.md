# 031. Release publishes to npm via Trusted Publishing (OIDC), not a long-lived `NPM_TOKEN`

**Status:** accepted

> Extends the publish flow in [ADR 008](./008-npm-package-shape.md). The release workflow lives at `.github/workflows/release.yml`.

## Context

[ADR 008](./008-npm-package-shape.md) settled the package shape and noted releases would be "published manually for initial releases." That flow is now automated: pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`, which verifies the tag matches `package.json`, runs the gate, builds, and publishes.

The open question was how that workflow authenticates to npm. The default pattern is a long-lived automation token stored as `secrets.NPM_TOKEN`. A repo secret is a standing credential: it doesn't expire, it grants publish rights to anyone who can run a workflow (or read the secret via a malicious PR/action), and rotating it is a manual chore that tends not to happen.

npm Trusted Publishing exchanges a short-lived GitHub OIDC token for a scoped, single-publish credential at job runtime. There is no secret to leak, store, or rotate, and provenance attestation is generated automatically as part of the exchange.

## Decision

The release workflow publishes via npm Trusted Publishing. Concretely:

- The job declares `permissions: id-token: write` (plus `contents: read`) so GitHub mints the OIDC token.
- `npm publish --access public` runs with **no** `NODE_AUTH_TOKEN` / `NPM_TOKEN` — the npm CLI performs the OIDC exchange itself.
- The workflow upgrades the npm CLI (`npm install -g npm@latest`) because Trusted Publishing requires npm ≥ 11.5.1, newer than the npm bundled with the Node 20 runtime.
- `--provenance` is dropped: provenance is emitted automatically under Trusted Publishing, so the flag is redundant.

**One-time setup on npmjs.com (required, not done by the workflow):** on the `evolving` package, under *Settings → Publishing access → Trusted Publishers*, add this GitHub repository and the `release.yml` workflow as a trusted publisher. Until that link exists, OIDC publishes are rejected. Once it exists, the old `NPM_TOKEN` repo secret is unused and should be deleted.

## Alternatives considered

- **Long-lived `NPM_TOKEN` repo secret.** Rejected: standing credential with no expiry, a leak/rotation liability, and no provenance unless explicitly wired. Trusted Publishing removes the secret entirely.
- **Granular short-lived token minted per release.** Rejected: still a secret to manage and inject; OIDC achieves the same short-lived scoping with nothing stored.

## Consequences

**Easier:**
- No npm secret to store, leak, or rotate; publish rights are bound to the specific repo + workflow, not to whoever holds a token.
- Provenance attestation is automatic.

**Harder / sharper edges:**
- Requires the one-time npmjs.com trusted-publisher configuration; a fresh clone or a forked/renamed repo won't publish until that link is (re)established.
- Tied to GitHub Actions OIDC. Publishing from a different CI provider, or `npm publish` from a laptop, needs a different auth path (a token) and is no longer the supported route.
- The `npm install -g npm@latest` step pins the floor implicitly; if the Node runtime is ever downgraded, the upgrade step is what keeps npm ≥ 11.5.1.

**What would invalidate this:**
- Moving releases off GitHub Actions, which removes the OIDC issuer this depends on.
