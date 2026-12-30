# Web vault

Ampwarden serves Vaultwarden's prebuilt web vault (`dani-garcia/bw_web_builds`, GPL-3.0),
unmodified, from a private S3 bucket behind the vault's CloudFront distribution. Why this build,
and the rest of the design: [ADR 5](adr/0005-web-vault.md).

| Piece                              | What it does                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `web-vault.sha256`                 | The pinned release: one line from the release's `sha256sums.txt`                |
| `scripts/fetch-web-vault.ts`       | Downloads the release, checks its SHA-256, unpacks it into `build/web-vault`     |
| `src/web-vault/`                   | The pin parser, the strict tar reader, the hashed-asset rule, `vaultwarden.css`  |
| `amplify/custom/web-vault.ts`      | The bucket, the upload with cache headers, and the response headers for #22      |

## Fetching it

```sh
npm run web-vault:fetch                          # download, or reuse build/cache
npm run web-vault:fetch -- --from <tarball>      # use a tarball you downloaded yourself
```

Both check the tarball against `web-vault.sha256`. The Amplify build runs the first form before
`ampx pipeline-deploy`. A branch deployment fails to synthesize unless `build/web-vault` holds
the pinned release. A sandbox deploys the web vault only if you've fetched it, and otherwise
creates an empty bucket and prints a warning. `build/` is git-ignored.

Until #22 adds the CloudFront distribution, the bucket isn't served anywhere.

## Upgrading

1. Pick the release. Prefer the one the latest Vaultwarden release pins: `vault_version` in
   its `docker/DockerSettings.yaml`. Read the `bw_web_builds` release notes and the Bitwarden
   web release notes in between.
2. Download `bw_web_<tag>.tar.gz`, its `.asc` signature and `sha256sums.txt` from the release,
   and check the signature:

   ```sh
   gpg --verify bw_web_<tag>.tar.gz.asc bw_web_<tag>.tar.gz
   ```

   Releases so far are signed by key `13BB 3A34 C9E3 8025 8CE4 3D59 5CB1 50B3 1F64 26BC`. Check
   that fingerprint against the `bw_web_builds` repository or the Vaultwarden maintainers before
   trusting it; a pin is only as good as this step. (The release workflow attests only the
   container images, not the tarball.)
3. Replace the line in `web-vault.sha256` with the tarball's line from `sha256sums.txt`.
4. In the same PR, raise the `/api/config` version if the new web vault needs it (see
   `docs/compatibility.md`, from #80), and update `src/web-vault/vaultwarden.css` from Vaultwarden's
   `src/static/templates/scss/vaultwarden.scss.hbs` at the matching release.
5. Run `npm run web-vault:fetch && npm run check`, and after the merge check the web vault on
   staging: it loads, and you can log in and sync.

## Caching

The upload sets `Cache-Control` per file:

- Files with a content hash in their name (`main.68a82fe82ef22fa1a660.js`,
  `bd26f4a708570b994235.module.wasm`): `public, max-age=31536000, immutable`.
- Everything else, including `index.html`, `app-id.json` and `locales/*/messages.json`:
  `no-cache`, so browsers and CloudFront revalidate them on every load.

`.wasm` files are uploaded with `Content-Type: application/wasm`, which
`WebAssembly.instantiateStreaming` requires. `index.html` and the other unhashed files go up
last, after every hashed asset they can refer to. Nothing is deleted: the previous release's
hashed files stay, so a tab that loaded it can still fetch its lazily loaded chunks.

## Response headers

`defineWebVaultHeaders` in `amplify/custom/web-vault.ts` defines three CloudFront response
headers policies, ported from Vaultwarden's `AppHeaders` (`src/util.rs`). #22 attaches them:

| Paths                          | Policy       | Differs in                                                       |
| ------------------------------ | ------------ | ---------------------------------------------------------------- |
| default (`/*`)                 | `app`        | the web vault CSP, `X-Frame-Options: SAMEORIGIN`, CORP           |
| `/*connector.html`             | `connectors` | no CSP and no `X-Frame-Options`, so WebAuthn popups and frames work |
| `/images/*`, `/favicon.ico`    | `images`     | a CSP that blocks scripts in SVGs; no CORP, which desktop apps trip on |

All three send HSTS (two years, without `includeSubDomains` or `preload`, since the vault
hostname may sit under someone else's domain), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: same-origin`, `X-XSS-Protection: 0`, `X-Robots-Tag: noindex, nofollow` and a
`Permissions-Policy` that turns every listed feature off.

The web vault CSP is Vaultwarden's without the Duo hosts (Ampwarden has no Duo two-step login)
and without Vaultwarden's configurable extra sources. A feature that needs another origin adds
it here.

## `css/vaultwarden.css`

The web vault's `index.html` loads `css/vaultwarden.css`, which Vaultwarden generates per
request to hide what the server doesn't support. Ampwarden ships a static port,
`src/web-vault/vaultwarden.css`, uploaded with the `no-cache` files. Its last section hides
features Ampwarden doesn't have yet. **The PR that implements one removes its rule:**

| Rule                                          | Hides                          | Removed by |
| --------------------------------------------- | ------------------------------ | ---------- |
| `app-root a[routerlink='/signup']`            | the sign-up link               | #13        |
| `.providers-2fa-1`                            | two-step login by email        | #27        |
| `.providers-2fa-7`                            | security keys and passkeys     | #28        |
| `bit-nav-item[route='settings/emergency-access']` | emergency access           | #46        |
| `bit-nav-item[route='sends']`                 | Send                           | #31        |
| `.providers-2fa-3`                            | YubiKey OTP                    | not planned |

## Using another build

Set `AMPWARDEN_WEB_VAULT_DIR` to a folder holding a web vault (its `index.html` at the top) to
deploy that instead, for example a build of `bitwarden/clients` `apps/web` in self-hosted mode.
It isn't checked against `web-vault.sha256`. If the folder has its own `css/vaultwarden.css`,
that one is kept.

## Known gaps

- `app-id.json` is the release's own, which lists `vault.bitwarden.com`. Vaultwarden serves one
  naming its own domain, for the FIDO U2F AppID extension; security keys (#28) should do the
  same.
- `404.html` isn't used: CloudFront's error responses (#22) decide what a missing path returns.
