# Web vault

Ampwarden serves Vaultwarden's prebuilt web vault (`dani-garcia/bw_web_builds`, GPL-3.0),
unmodified, from a private S3 bucket behind the vault's CloudFront distribution. Why this build,
and the rest of the design: [ADR 5](adr/0005-web-vault.md).

| Piece                              | What it does                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `web-vault.sha256`                 | The pinned release: one line from the release's `sha256sums.txt`                |
| `scripts/fetch-web-vault.ts`       | Downloads the release, checks its SHA-256, unpacks it into `build/web-vault`; runs with plain `node` |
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
creates an empty bucket and prints a warning. Any synth, a sandbox's included, fails if
`build/web-vault` is from another pin (after you pull a pin upgrade, say): fetch again.
`build/` is git-ignored.

The fetch runs with plain `node`, using Node's built-in type stripping, so no tsx, esbuild or
other package runs with the build's AWS credentials. `src/web-vault/{pin,tar,fetch}.ts` import
only Node built-ins and each other, with `.ts` paths, and use only erasable TypeScript syntax.

Until #22 adds the CloudFront distribution, the bucket isn't served anywhere.

## Upgrading

1. Pick the release. Prefer the one the latest Vaultwarden release pins: `vault_version` in
   its `docker/DockerSettings.yaml`. Read the `bw_web_builds` release notes and the Bitwarden
   web release notes in between.
2. Download `bw_web_<tag>.tar.gz`, its `.asc` signature and `sha256sums.txt` from the release,
   and check the signature:

   ```sh
   gpg --verify --assert-signer=<fingerprint> bw_web_<tag>.tar.gz.asc bw_web_<tag>.tar.gz
   ```

   `--assert-signer` (GnuPG 2.4.1 or later) matters: plain `gpg --verify` reports a good
   signature from *any* key in your keyring. With an older GnuPG, use `gpgv --keyring <file with
   only that key>`. `sha256sums.txt` comes from the same release as the tarball, so it proves
   nothing about who made it; the signature is the only check that does.

   Releases so far are signed by key `13BB 3A34 C9E3 8025 8CE4 3D59 5CB1 50B3 1F64 26BC` (read
   from the signature packets, not yet checked against an independent source). Confirm the
   fingerprint with the `bw_web_builds` or Vaultwarden maintainers before trusting it; a pin is
   only as good as this step. (The release workflow attests only the container images, not the
   tarball.) Say in the PR who checked the signature, and how.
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

`.wasm` files are uploaded with `Content-Type: application/wasm`, so the web vault's loader can
use `WebAssembly.instantiateStreaming` rather than its slower fallback. Other content types come
from the deployment handler's guess (Python's `mimetypes`), which likely leaves fonts and source
maps as `binary/octet-stream`; browsers load them anyway. `index.html` and the other unhashed
files go up last, after every hashed asset they can refer to.

The hashed group's upload also prunes. It deletes every object that is neither in the current
release nor has a hashed name, so a connector page or script that a release drops disappears on
the upgrade. The previous releases' hashed files stay, so a tab that loaded one can still fetch
its lazily loaded chunks.

## Response headers

`defineWebVaultHeaders` in `amplify/custom/web-vault.ts` defines three CloudFront response
headers policies, ported from Vaultwarden's `AppHeaders` (`src/util.rs`). #22 attaches them:

| Paths                                      | Policy       | Differs in                                                       |
| ------------------------------------------ | ------------ | ---------------------------------------------------------------- |
| default (`/*`)                             | `app`        | the web vault CSP, `X-Frame-Options: SAMEORIGIN`, CORP           |
| each of `WebVault.connectorPaths`          | `connectors` | no CSP and no `X-Frame-Options`, so WebAuthn popups and frames work |
| `/images/*`, `/favicon.ico`, `/icons/*`    | `images`     | a CSP that blocks scripts in SVGs; no CORP, which the desktop app trips on |

`connectorPaths` names the release's six top-level `*connector.html` pages exactly. A wildcard
like `/*connector.html` would hand the exemption to any key ending that way.

All three send HSTS (two years, without `includeSubDomains` or `preload`, since the vault
hostname may sit under someone else's domain), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: same-origin`, `X-XSS-Protection: 0`, `X-Robots-Tag: noindex, nofollow` and a
`Permissions-Policy` that turns every listed feature off.

The web vault CSP is Vaultwarden's without its configurable extra sources and without the Duo
hosts. Web vault 2025.x uses frameless Duo, a top-level redirect through
`duo-redirect-connector.html`, which `child-src` and `frame-src` don't govern, so the hosts
aren't needed even if Duo is added later. A feature that needs another origin adds it here.

### What #22 must do

These come from how Vaultwarden serves the web vault and what a plain S3 origin doesn't do:

- **Redirect `/index.html` to `/`.** The web vault takes its base URL from the page URL, so at
  `/index.html#/login` it would call `/index.html/api/...`. Vaultwarden redirects
  (`web_index_direct` in `src/api/web.rs`); a viewer-request CloudFront Function can do the same.
  Serve `/` with `index.html` as the default root object.
- **No distribution-level custom error responses**, and no SPA fallback to `index.html`. They
  apply to every behavior, so they would replace the JSON error bodies from `/api` and
  `/identity`, and a fallback would serve the vault (under whatever headers policy matches the
  path) at made-up URLs. The web vault uses hash routing and needs no fallback.
- **Attach the policies as in the table above**, the `images` one on the icons Lambda's
  `/icons/*` too, and none of them on `/notifications/*`: Vaultwarden strips these headers from
  WebSocket upgrades.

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
| `.providers-2fa-0`                            | authenticator app              | #26        |
| `.providers-2fa-2`                            | Duo                            | no issue yet |
| `.providers-2fa-3`                            | YubiKey OTP                    | not planned |

## Using another build

Set `AMPWARDEN_WEB_VAULT_DIR` to a folder holding a web vault (its `index.html` at the top) to
deploy that instead, for example a build of `bitwarden/clients` `apps/web` in self-hosted mode.
It isn't checked against `web-vault.sha256`, so a branch deployment also needs
`AMPWARDEN_WEB_VAULT_UNPINNED=true`, and refuses the folder without it: one stray console
variable (Amplify applies app-level variables to every branch) must not swap production's web
vault. A sandbox needs only the first. The folder may not contain symlinks. If it has its own
`css/vaultwarden.css`, that one is kept.

## If a bad release was deployed

Pruning removes a bad release's unhashed files when the next release deploys, but not its hashed
ones. The bucket is versioned, and keeps replaced and deleted versions for 14 days, so you can
see what was served and when. To clear the bucket completely: revert the pin, empty the bucket (`aws s3 rm
s3://<bucket> --recursive`, by someone with access to the account), redeploy the branch, and
invalidate the CloudFront distribution (`/*`).

## Known gaps

- `app-id.json` is the release's own: it lists `vault.bitwarden.com`, starts with a byte order
  mark, and is served as `application/json`. Vaultwarden generates one naming its own domain, as
  `application/fido.trusted-apps+json`, for the FIDO U2F AppID extension of legacy security keys.
  Security keys (#28) should do the same.
- `404.html` isn't used: a missing key is S3's 403 (see "What #22 must do").
- Vaultwarden's `/api/hibp/breach` answers with a logo at `/vw_static/hibp.png`, which this
  bucket doesn't have. The breach report (#56) should serve its own or return no logo.
- The release signing key isn't committed, and CI doesn't check the signature. See Upgrading.
