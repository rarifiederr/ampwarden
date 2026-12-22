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

You need Node.js 26 (see `.nvmrc`; `nvm use` picks it up) and, for a cloud
sandbox, an AWS profile set up for Amplify (see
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

### Dev container

`.devcontainer/` defines a self-contained development environment: Ubuntu 24.04
with Node 26 (matching `.nvmrc`), the Claude Code CLI, the GitHub CLI and the
AWS CLI. In VS Code, run **Dev Containers: Reopen in Container**. The container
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

The sandbox writes `amplify_outputs.json` (git-ignored). Branch deployments
(`main`, `dev`) are run by Amplify Hosting, not from a laptop.

### CI and branch deployments

- **GitHub Actions** (`.github/workflows/ci.yml`) runs `npm ci`, `npm run check`
  and `npm audit --omit=dev --audit-level=high` on every pull request and on
  pushes to `main` and `dev`. It is one job with the npm cache, to keep the
  Actions bill small.
- **Dependabot** (`.github/dependabot.yml`) opens weekly, grouped updates for
  npm packages and GitHub Actions.
- **Amplify Hosting** builds connected branches with `amplify.yml`, which runs
  `npx ampx pipeline-deploy` for the branch: `main` deploys production
  (`vault.rarifiederr.com`) and `dev` deploys staging
  (`vault-dev.rarifiederr.com`). The web vault is served by the backend's own
  CloudFront distribution (ADR 3), so Amplify Hosting publishes only a
  placeholder page.

Connecting Amplify Hosting is a one-time console step for the AWS account
owner: in the Amplify console, create an app from the GitHub repository,
connect the `main` and `dev` branches, and give the app a service role that
can deploy the backend (the console offers to create one). Amplify picks up
`amplify.yml` from the repository.

### Layout

| Path                                                       | Contents                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------- |
| `amplify/backend.ts`                                       | Backend definition (`defineBackend`)                                 |
| `amplify/functions/identity`                               | Router Lambda for `/identity/*`                                      |
| `amplify/functions/api`                                    | Router Lambda for `/api/*`                                           |
| `amplify/custom/`                                          | CDK stacks Amplify doesn't model, added with `backend.createStack()` |
| `src/http`, `src/models`, `src/repositories`, `src/crypto` | Shared modules used by the Lambdas                                   |
| `test/`                                                    | Vitest tests                                                         |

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
