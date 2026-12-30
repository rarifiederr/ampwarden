# 5. Web vault: Vaultwarden's prebuilt release, pinned by checksum

Date: 2026-12-30 · Status: proposed · Issue: #21

ADR 4 is reserved for customer managed keys (#78).

## Context

The web vault is the Bitwarden web client (`bitwarden/clients`, `apps/web`) served from the
vault's own origin (ADR 3). Ampwarden needs a build of it that works against a third-party
server, at a version it chooses, and an upgrade path that is one small PR.

Everything in the Amplify build runs with the service role's credentials, which can deploy the
whole backend (README, "CI and branch deployments"). Whatever produces the web vault in that
build must not run third-party code it doesn't need.

## Options

- **A: Vaultwarden's prebuilt release** (`dani-garcia/bw_web_builds`, GPL-3.0). A tarball of
  static files per release, built in GitHub Actions from `bitwarden/clients` with patches for
  self-hosted servers: Vaultwarden branding, the self-hosted environment, and the hooks
  `css/vaultwarden.css` uses to hide what a third-party server doesn't offer. Each release has
  `sha256sums.txt` and a detached GPG signature. Vaultwarden pins the same builds (as container
  image digests) and is the reference implementation Ampwarden already tracks.
- **B: build `apps/web` ourselves** in self-hosted mode. No third-party patches, but the build
  installs and runs thousands of npm packages, takes a large machine and many minutes, and
  would have to run either in the Amplify build (with the service role's credentials) or in a
  separate pipeline that publishes an artifact for the deploy to verify.

## Decision

Option A.

- `web-vault.sha256` pins the release: one line copied from the release's `sha256sums.txt`.
  The tag comes from the file name, so upgrading is a one-line PR.
- The Amplify build runs `npm run web-vault:fetch` before `ampx pipeline-deploy`. It downloads
  the tarball, refuses it unless its SHA-256 matches the pin, and unpacks it with a strict
  ustar reader written for this (regular files and folders only, nothing outside `web-vault/`).
  The script runs with plain `node` and imports only Node built-ins, so neither the release nor
  any npm package runs in this step; the release is uploaded as static files.
- The backend deploys the unpacked files to a private S3 bucket with `BucketDeployment`:
  hashed assets with a year of `immutable` caching, everything else (`index.html`,
  `app-id.json`, locales, images) with `no-cache`, and `index.html` last. Objects that are
  neither in the release nor hashed are pruned; older hashed files stay, so a browser that
  loaded the previous release can still fetch its chunks.
- A branch deployment fails to synthesize without the pinned web vault. A sandbox without it
  gets an empty bucket and a warning.
- The release is shipped unmodified, as `CONTRIBUTING.md` asks for third-party builds.
  Ampwarden adds one file of its own beside it, `css/vaultwarden.css`, ported from Vaultwarden's
  template (Vaultwarden renders it per request; Ampwarden ships it statically).
- The response headers (CSP and the rest) are ported from Vaultwarden's `AppHeaders` and
  attached per path by the CloudFront distribution in #22.
- The bucket uses SSE-S3: it holds only the public web vault, which CloudFront serves to anyone.
  This is the exemption #78 proposes for ADR 4.
- `AMPWARDEN_WEB_VAULT_DIR` deploys another folder instead, for anyone who builds the web vault
  themselves (option B). It skips the pin check, so a branch deployment also needs
  `AMPWARDEN_WEB_VAULT_UNPINNED=true`: an owner's deliberate choice, never a default.

## Consequences

- The web vault version is Vaultwarden's choice of patches on top of Bitwarden's release, and
  new Bitwarden web releases reach Ampwarden only after `bw_web_builds` publishes them. The
  web vault, `/api/config`'s version and Vaultwarden's own pairing (its `DockerSettings.yaml`)
  are upgraded together.
- The checksum pin is trust on first use: whoever opens an upgrade PR must check the tarball's
  GPG signature against the release key (docs/web-vault.md) before the pin merges. Committing
  that key and checking the signature in CI (which has no AWS credentials) is a follow-up.
- The web vault shows Vaultwarden's branding and links to Vaultwarden's issue tracker. Bugs in
  the patched web vault are reported there, as their README asks; Ampwarden bugs here.
- The build downloads about 26 MB from GitHub on every deploy, and fails if GitHub is down.
