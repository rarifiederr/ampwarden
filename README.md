# Ampwarden

Ampwarden is a self-hostable, serverless password manager server that speaks the
Bitwarden client API, built on AWS Amplify Gen 2 (Lambda, API Gateway, DynamoDB,
S3, KMS, SES and CloudFront).

The goal is that the official Bitwarden apps (web vault, browser extensions,
desktop, iOS, Android and the `bw` CLI) can point at an Ampwarden URL as a
"self-hosted" server and work normally, while the whole thing runs for a few
dollars a month with no servers to patch.

> **Unofficial project.** Ampwarden is an independent, community-style
> implementation. It is not affiliated with, endorsed by, or supported by
> Bitwarden, Inc. "Bitwarden" is a trademark of Bitwarden, Inc. and is used here
> only to describe client compatibility. Please don't report Ampwarden issues to
> Bitwarden.

## Status

Planning. The roadmap, phases and work items live in GitHub issues and
milestones. Start with the **Roadmap** epic issue.

## How it works, in one paragraph

Bitwarden is end-to-end encrypted: clients derive keys from the master password
and send the server only encrypted blobs ("EncStrings") plus a hash of the
master key. That makes a compatible server mostly an authenticated, permissioned
store of opaque data. Ampwarden implements the identity endpoints
(`/identity/connect/token` and friends), the vault API (`/api/sync`, ciphers,
folders, sends, organizations), attachments in S3, and email through SES, as
TypeScript Lambdas behind API Gateway, with JWTs signed by an asymmetric KMS
key. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/API-SURFACE.md](docs/API-SURFACE.md).

## Development

You need Node.js 26 (see `.nvmrc`; `nvm use` picks it up), Java 17 or newer for
the repository tests (they start DynamoDB Local from the `dynamo-db-local` dev
dependency, which bundles the jar), and, for a cloud sandbox, an AWS profile set up for Amplify (see
[Configure AWS for local development](https://docs.amplify.aws/react/start/account-setup/)).

```sh
npm install         # install dependencies
npm run lint        # oxlint
npm run typecheck   # tsc, strict mode
npm test            # Vitest
npm run format      # Prettier (format:check to verify only)
npm run synth       # synthesize the backend to cdk.out/ without AWS credentials
npm run check       # lint, typecheck, format check and tests (the tests include a synth)
```

The tests start one in-memory DynamoDB Local for the run. To use one you started
yourself (for example the `amazon/dynamodb-local` container), set
`DYNAMODB_ENDPOINT=http://localhost:8000` (DynamoDB Local only: some tests read a
GSI right after writing, which real DynamoDB makes eventually consistent). The
table layout is in
[docs/data-model.md](docs/data-model.md).

### Dev container

`.devcontainer/` defines a self-contained development environment: Ubuntu 24.04
with Node 26 (matching `.nvmrc`), the Claude Code CLI, the GitHub CLI and the
AWS CLI, and a Java runtime for DynamoDB Local. In VS Code, run **Dev Containers:
Reopen in Container**. The container
runs `npm ci` when it's created.

- **Git over SSH:** VS Code forwards your host's SSH agent, so `git push` uses
  the key your host agent holds. Check that it has one with `ssh-add -l` on the
  host (if not, run `ssh-add`), then check `ssh -T git@github.com` inside the
  container. GitHub's host key is preinstalled.
- **Logins:** Claude Code, `gh` and AWS logins aren't shared with the host. Run
  `claude`, `gh auth login` and `aws configure sso` (or `aws configure`) once
  inside the container. Named volumes keep `~/.claude`, `~/.config/gh` and
  `~/.aws`, and the container's Linux `node_modules`, across rebuilds. To start
  over, delete the matching `ampwarden-*` volume (`docker volume ls`).
- **Feature versions** are pinned in `devcontainer-lock.json`. To refresh them,
  run `npx @devcontainers/cli upgrade --workspace-folder .`

### Cloud sandbox

Each developer can deploy a personal copy of the backend:

```sh
npx ampx sandbox                      # deploy and watch for changes
npx ampx sandbox --profile <profile>  # use a named AWS profile
npx ampx sandbox delete               # tear the sandbox down
```

The first sandbox in a new AWS account or region asks you to bootstrap CDK
there. `ampx sandbox` watches only `amplify/`, so after editing shared code in
`src/`, save a file under `amplify/` (or restart the sandbox) to redeploy.

To deploy the web vault into your sandbox too, run `npm run web-vault:fetch`
first (see `docs/web-vault.md`); without it the sandbox gets an empty web vault
bucket and a warning. After pulling a change to `web-vault.sha256`, fetch again:
a stale `build/web-vault` fails the synth.

The sandbox writes `amplify_outputs.json` (git-ignored). Branch deployments
(`main`, `dev`) are run by Amplify Hosting, not from a laptop.

`amplify_outputs.json` has the HTTP API's URL under `custom.apiUrl`; check a
deployment with `curl "$(jq -r .custom.apiUrl amplify_outputs.json)/api/alive"`, and see what
clients are told with `/api/config` (its version is explained in
[docs/compatibility.md](docs/compatibility.md)).
Until the CloudFront distribution lands (#22), that URL is the server URL to give
a Bitwarden client. The routers allow CORS from the official browser extensions
and from the `VAULT_ORIGIN` environment variable, which #22 sets to the vault
hostname.

### CI and branch deployments

- **GitHub Actions** (`.github/workflows/ci.yml`) runs `npm ci`, `npm run check`
  and `npm audit --omit=dev --audit-level=high` on every pull request and on
  pushes to `main` and `dev`. It is one job with the npm cache, to keep the
  Actions bill small. The audit covers `dependencies`, where packages the
  Lambdas import at runtime belong (see `CONTRIBUTING.md`); build tooling stays
  in `devDependencies`.
- **Dependabot** (`.github/dependabot.yml`) opens weekly, grouped updates for
  npm packages and GitHub Actions against `dev`, and waits at least a week after
  a release before proposing it. Security updates always target `main`, the
  default branch.
- **Amplify Hosting** builds connected branches with `amplify.yml`, which runs
  `ampx pipeline-deploy` for the branch: `main` is production and `dev` is
  staging. Per ADR 3 these will serve `vault.rarifiederr.com` and
  `vault-dev.rarifiederr.com` from the backend's own CloudFront distribution
  once #21 and #22 land, so Amplify Hosting publishes only a placeholder page.

Amplify Hosting is connected in a dedicated AWS account, in `us-west-2`. To set
it up again elsewhere, bootstrap CDK in the account and region, create an
Amplify app from the GitHub repository, connect the `main` and `dev` branches,
use the Amazon Linux 2023 build image (Node 26 doesn't run on the older Amazon
Linux 2 image), and give the app a service role that can deploy the backend.
Amplify picks up `amplify.yml` from the repository, which also installs
`libatomic`: Node 26 needs it and the build image doesn't include it.

Changes go to `dev` first. Once staging has deployed, promote them with a pull
request from `dev` to `main`.

Every build command, including npm install scripts, runs with that service
role's AWS credentials, in the account that holds vault data and signing keys.
So:

- **Never turn on branch auto-detection or pull-request previews.** On a public
  repository they would build untrusted code with the service role.
- **Protect `main` and `dev`.** Amplify builds every push to a connected branch
  whether or not CI passed, and reads `amplify.yml` from that branch. Require
  pull requests and a passing `check` status, and block force-pushes, on both.
- **Prefer a dedicated AWS account** for Ampwarden (ideally one for staging and
  one for production), or scope the service role down. The console's default
  role together with CDK bootstrap's default execution role is close to
  account administrator.

### Layout

| Path                                           | Contents                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `amplify/backend.ts`                           | Backend definition (`defineBackend`)                                 |
| `amplify/functions/identity`                   | Router Lambda for `/identity/*`                                      |
| `amplify/functions/api`                        | Router Lambda for `/api/*`                                           |
| `amplify/functions/icons`                      | Router Lambda for `/icons/*`                                         |
| `amplify/custom/data.ts`                       | The DynamoDB table and its KMS key                                   |
| `amplify/custom/http-api.ts`                   | API Gateway HTTP API with a catch-all route per router Lambda        |
| `amplify/custom/web-vault.ts`                  | The web vault bucket and upload, and its response headers            |
| `amplify/custom/`                              | CDK stacks Amplify doesn't model, added with `backend.createStack()` |
| `src/http`                                     | Shared router: errors, CORS, logging, gzip, JSON request parsing     |
| `src/email`                                    | Transactional email through SES (see `docs/email.md`)                |
| `src/metadata`                                 | `/api/config` contents and the reported Bitwarden server version     |
| `src/web-vault`, `web-vault.sha256`            | The pinned web vault release and its fetch (see `docs/web-vault.md`) |
| `src/models`, `src/repositories`, `src/crypto` | Shared modules used by the Lambdas                                   |
| `test/`                                        | Vitest tests                                                         |

## Prior art

- [Vaultwarden](https://github.com/dani-garcia/vaultwarden) (AGPL-3.0), the
  Rust community server. Ampwarden uses it as the behavioral reference for the
  API surface. Ampwarden uses the same license, so its logic may be ported with
  attribution.
- [Bitwarden server](https://github.com/bitwarden/server) and
  [Bitwarden clients](https://github.com/bitwarden/clients), the official
  sources of truth for request and response shapes.

## License

[GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).
See [docs/adr/0001-license.md](docs/adr/0001-license.md) and
[CONTRIBUTING.md](CONTRIBUTING.md).
