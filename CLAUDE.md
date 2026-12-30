# Ampwarden

A Bitwarden-compatible password server on AWS Amplify Gen 2. This repository is public and `main` is production, so treat every merge as a deployment and every commit as published.

Read before changing things:

- `README.md`: development, sandboxes, and "CI and branch deployments"
- `CONTRIBUTING.md`: code provenance, which dependencies go where, and what must never be logged
- `docs/ARCHITECTURE.md` and `docs/adr/`: the design and the decisions behind it

Run `npm run check` before every push. It covers lint, types, formatting and tests, including an offline synth.

## Branches and deployments

| Branch | Environment | Deploys                         |
| ------ | ----------- | ------------------------------- |
| `dev`  | staging     | on every merge, through Amplify |
| `main` | production  | on every merge, through Amplify |

- Branch from `dev` and open the PR against `dev`. Once staging has deployed successfully, promote it with a PR from `dev` to `main`.
- The "Main branch protection" ruleset covers both branches: PRs only, a passing `check`, resolved review threads, no force-pushes, no deletion, and nobody on the bypass list. Don't weaken it. Amplify builds every push whether or not CI passed, so the ruleset is what makes CI a deploy gate.
- Dependabot version updates target `dev`. Its security updates always target `main`, so merging one deploys straight to production; merge `main` back into `dev` afterwards.
- A green `check` doesn't prove that `amplify.yml` works. Only a real Amplify build does, so confirm the staging deployment after changing it.

## AWS

- Staging and production run in a dedicated AWS account named `ampwarden`, in `us-west-2`, which is bootstrapped for CDK. Sign in through IAM Identity Center. Lance's personal sandbox is in a different account, so check `aws sts get-caller-identity` before changing anything.
- The Amplify app is also named `ampwarden`. Its service role is called `AmplifySSRLoggingRole-…`, a misleading name that Amplify chose. It carries `AmplifyBackendDeployFullAccess` and is the role that deploys the backend, so don't delete it as unused.
- Never turn on branch auto-detection or pull-request previews in Amplify. They would build untrusted code with that role's credentials.
- Don't commit account IDs, sign-in URLs or email addresses.

## The Amplify build (`amplify.yml`)

Build commands run with the service role's AWS credentials, so keep third-party code in them to a minimum. `test/ci-config.test.ts` guards this file and the CI workflow; update it along with them.

- `sudo dnf install -y libatomic` must come before Node. Node 26 won't start without it, and the Amazon Linux 2023 build image doesn't include it. `sudo` is needed because builds don't run as root.
- `nvm install --skip-default-packages` stops the image from installing its own unpinned global packages, such as Cypress and Bower.
- `npm ci --ignore-scripts` hasn't been tried yet. It would keep package install scripts away from the credentials; test it on staging first.

## Pinned versions

- `.nvmrc` pins an exact Node version for reproducible builds. Dependabot doesn't update it, so change it by hand. When the major version changes, also update the dev container and the Lambda runtime in `amplify/backend.ts`.
- GitHub Actions are pinned to commit SHAs with the version in a comment. Dependabot updates those.
