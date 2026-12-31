# Testing against Bitwarden clients

Ampwarden is only useful if the official Bitwarden clients work against it, so
compatibility is measured three ways (see also section 7 of
[ARCHITECTURE.md](ARCHITECTURE.md)):

| Layer          | What it checks                                                                       | Where                                |
| -------------- | ------------------------------------------------------------------------------------ | ------------------------------------ |
| Unit tests     | Handlers, repositories and the harness's own helpers                                 | `test/`, run by `npm run check`      |
| End-to-end     | The official `bw` CLI logs in, syncs and edits a vault, decrypting it itself         | `e2e/*.e2e.ts` except contract       |
| Contract       | The same scripted requests against Vaultwarden and Ampwarden, compared by shape      | `e2e/contract.e2e.ts`                |
| Manual (GUI)   | Web vault, browser extensions, desktop, iOS and Android                              | The checklist below                  |

The end-to-end and contract suites make real HTTP requests to a running server,
so `npm test` never runs them.

## Setup

The `bw` CLI lives in its own package under `e2e/`, so the Amplify build, which
runs with AWS credentials, never installs it. Install it once:

```sh
npm ci --prefix e2e --ignore-scripts
```

Argon2id fixtures need `crypto.argon2`, in Node 24.7 and later (the repository pins Node 26 in `.nvmrc`).

The release builds of the `bw` CLI refuse plain-HTTP servers, `localhost`
included, so every server the end-to-end suite talks to must serve HTTPS. For a
local reference server, run Vaultwarden in Docker (the version the CI workflow
pins) with a throwaway certificate, and tell Node to trust it:

```sh
mkdir -p /tmp/vw-ssl
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
  -keyout /tmp/vw-ssl/key.pem -out /tmp/vw-ssl/cert.pem
docker run --rm -d --name vaultwarden-e2e -p 8443:80 -v /tmp/vw-ssl:/ssl:ro \
  -e ROCKET_TLS='{certs="/ssl/cert.pem",key="/ssl/key.pem"}' \
  -e I_REALLY_WANT_VOLATILE_STORAGE=true -e SIGNUPS_ALLOWED=true \
  -e LOGIN_RATELIMIT_MAX_BURST=1000 -e LOGIN_RATELIMIT_SECONDS=1 \
  -e UNAUTHENTICATED_RATELIMIT_MAX_BURST=1000 -e UNAUTHENTICATED_RATELIMIT_SECONDS=1 \
  vaultwarden/server:1.38.0
export NODE_EXTRA_CA_CERTS=/tmp/vw-ssl/cert.pem
```

The raised rate limits matter: the suites register and log in many times from
one address. With mail off, Vaultwarden returns the registration token in the
`send-verification-email` response, which is how the harness registers. If you
use an HTTPS proxy, make sure it isn't used for `localhost` (the CLI may not
honour `NO_PROXY`).

## Running the suites

```sh
# End-to-end: the bw CLI against a server
npm run test:e2e -- --target https://localhost:8443
npm run test:e2e -- --target https://localhost:8443 --skip-large   # without the 5,000-item vault

# Contract: a target compared with a reference (Vaultwarden)
npm run test:contract -- --reference https://localhost:8443 --target <ampwarden-url>

# Both
node scripts/e2e.mjs --suite all --reference https://localhost:8443 --target <url>
```

`--target` and `--reference` fall back to `AMPWARDEN_E2E_TARGET` and
`AMPWARDEN_E2E_REFERENCE`. Anything else is passed to Vitest, for example
`-t 'Argon2id'` to run one group. Naming suite files (`e2e/large-vault.e2e.ts`)
runs only those. The tests in a CLI group build on each other (the folder, then
the item in it), so filter by group, not by a single test. The target is the server URL a Bitwarden client
would use: for a sandbox, `custom.apiUrl` from `amplify_outputs.json` until the
CloudFront distribution (#22) gives it a hostname.

Every run creates new accounts with random `e2e-…@example.com` addresses and
random passwords unrelated to them, and deletes them at the end. Cleanup is best
effort: a cleanup that fails prints a warning naming the address (and adds it to
the CI job summary), but a cancelled or timed-out run leaves its accounts behind.
Never point the suites at a server whose accounts you can't spare, and never at
production.

### Against Ampwarden

The harness registers through `POST /identity/accounts/register/send-verification-email`
and expects the token in the response, as Vaultwarden returns it when it doesn't
mail it. A server that mails the token (Ampwarden with SES on, see #13) can't be
registered against this way; the harness stops with an error that says so.
That also means the target must allow open sign-up while the suites run.

The repository is public, and so are its Actions logs: a target URL given to the
workflow appears in the run log and the job summary.

## What each suite checks

### End-to-end (`e2e/cli.e2e.ts`, `e2e/large-vault.e2e.ts`)

For an account with each fixture KDF, PBKDF2 (600,000 iterations) and Argon2id
(3 iterations, 64 MiB, 4 threads), the client defaults for new accounts:

1. The harness registers the account over HTTP with client-side crypto
   (`e2e/lib/crypto.ts`): master key, master password hash, a user key wrapped by
   the stretched master key, and an RSA key pair. The CLI has no register
   command.
2. `bw login`, `bw sync` and `bw status`.
3. `bw create folder`, `bw create item` (a login in that folder), `bw get item`.
4. `bw edit item`, `bw delete item` (trash) and `bw restore item`.
5. `bw lock` and `bw unlock`.
6. A second CLI data directory (a second device) logs in and sees the item.
7. `bw delete item --permanent`.

Because the CLI derives keys and decrypts everything itself, a key-handling
mistake on either side (the harness or the server) fails these tests.

The size test imports a generated 5,000-item vault (20 folders) in one
`POST /api/ciphers/import`, as a client import sends it, checks that
`GET /api/sync` returns every item, and has the CLI decrypt them all. It records
the import request and sync response sizes (in the terminal, as test
annotations and in the CI job summary), and flags a response over Lambda's 6 MB
payload limit. It also checks that the import's folder assignments were kept. For reference, Vaultwarden 1.38.0 takes a 3.5 MB import
request (1.7 MB gzipped) and returns a 6.4 MB uncompressed sync response for this
vault, so Ampwarden's sync has to compress (#20).

### Contract (`e2e/contract.e2e.ts`)

`e2e/contract/steps.ts` scripts what a client does from first launch: server
metadata, prelogin (`/prelogin/password`, which the CLI calls, and `/prelogin`),
registration, the known-device check before and after login, password and
refresh grants (and a wrong password), config again once signed in, profile,
keys, revision date, password verification, domains, folder and cipher CRUD
including edit, trash and restore, a small import, sync (with and without
domains, and without a token), and account deletion. Steps after the refresh
grant use the refreshed token. The script runs against both servers in parallel, each with
its own fresh account, and for every step the target must match the reference:

- the same status code;
- a JSON body where the reference sent one, and none where it didn't;
- the same JSON shape: the same keys at every path, with the same types.

Values are never compared or printed. The rules follow what clients actually
depend on:

- Null on either side matches any type (a nullable field's value depends on
  data), and an empty array matches any array.
- Keys that differ only in the case of their first letter match, because
  clients read response keys that way (`ErrorModel` and `errorModel`).
- A key only the target sends is a warning, not a failure: clients ignore keys
  they don't know. A key only the reference sends fails.
- For an error the reference answers without a JSON body (Vaultwarden's 401 is
  `text/html`), only the status is compared.
- A step can ignore paths that legitimately differ: the feature flags in
  `/api/config`, and keys Vaultwarden adds for itself that no client reads
  (`profile._status`, `profile.organizationsNew`, `policiesNew` in sync). A step that needs a value from an earlier step that failed (an
access token, a folder id) is reported as skipped on that server, and fails.

In CI the suite writes a table of every step's result, warnings included, to the
job summary.

Known gaps, for later issues: the contract account uses PBKDF2 only; empty
lists (sends, collections, policies) are never compared by shape; registration
uses the long-standing flat `register/finish` body, not the newer
`masterPasswordAuthentication`/`masterPasswordUnlock` one; and archive is not
covered.

## In CI

`.github/workflows/compat.yml` (the **Compatibility** workflow) starts a
Vaultwarden container with a throwaway certificate as the reference server and
runs the suites:

- **On demand:** Actions > Compatibility > Run workflow, with the target URL (for
  example the staging stack) and which suites to run. GitHub only offers this
  once the workflow file is on the default branch.
- **On pull requests that change the harness**, both suites run against the
  Vaultwarden container itself, which checks the harness, not Ampwarden.

The workflow holds no secrets and no AWS credentials. It isn't a required check.
Its Vaultwarden version is pinned in the workflow and the `bw` CLI version in
`e2e/package.json` (Dependabot proposes CLI updates); bump Vaultwarden by hand.
Tracking new client releases is #58.

## Manual checklist for the GUI clients

Copy this template into the acceptance issue for a phase (or a PR that needs
it), one copy per client, and fill it in. Use a fresh account for each client
unless a step says otherwise.

```markdown
### <Client> <version> on <OS / browser> against <server URL>, <date>

Setup
- [ ] Self-hosted environment set to the server URL; the client accepts it
- [ ] Server version shown in Settings > About (or equivalent) is what `/api/config` reports

Account
- [ ] Create an account (the verification email arrives, the link works)
- [ ] Log in; the vault opens
- [ ] Log in with an Argon2id account
- [ ] Lock and unlock with the master password
- [ ] Log out and back in

Vault
- [ ] Create a login item with a URI, a custom field and a note
- [ ] Edit it; the change shows on a second client after sync
- [ ] Create a folder, move the item into it, rename the folder
- [ ] Create a card, an identity, a secure note and an SSH key item
- [ ] Mark an item as favorite
- [ ] Delete an item to the trash, restore it, delete it permanently
- [ ] Manual sync; changes from another client appear

Client-specific
- [ ] Browser extension: autofill a login on a test page; save a new login from a form
- [ ] Desktop: unlock with biometrics or a PIN (if offered)
- [ ] Mobile: autofill in another app; unlock with biometrics or a PIN

Notes
- Errors, odd behavior, screenshots (never of real vault contents):
```
