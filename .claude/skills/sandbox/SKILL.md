---
name: sandbox
description: Get this repo's Amplify Gen 2 backend sandbox ready to use. Reuses the developer's existing sandbox (a running `ampx sandbox` watcher, or a deployed stack with no watcher) and otherwise sets up a new one end to end (AWS SSO login, CDK bootstrap check, first deploy, amplify_outputs.json). Use it whenever someone wants to test backend changes or point a Bitwarden client at a backend, says "sandbox", "start/restart/reuse my sandbox", "deploy my backend", "set up AWS for dev", or gets errors that point at a missing or stale amplify_outputs.json, an expired SSO session, or MultipleSandboxInstancesError, even if they don't say "sandbox".
---

# Sandbox

A sandbox is a developer's own copy of the Ampwarden backend (`amplify/backend.ts`: the `identity` and `api` router Lambdas, plus any CDK stacks in `amplify/custom/`), named by an identifier such as `lance`. Its root stack is `amplify-ampwarden-<identifier>-sandbox-<hash>` in `us-west-2` (set `AWS_REGION` to use another region). README.md → "Cloud sandbox" is the human version of this; this skill automates it.

The goal is a sandbox that is deployed, a watcher that redeploys on edits to `amplify/`, and an `amplify_outputs.json` generated from it, reached with as little new AWS work as possible. Reusing is quick and free. Creating a new stack takes several minutes and leaves resources behind, so you only do that when there's nothing to reuse and the user agrees.

Use the local AWS CLI with the developer's profile for anything that changes state: `ampx` deploys, logins, `generate outputs`. `ampx` reads those local credentials and nothing else. For read-only checks there's one exception: if the local login is expired or missing and an AWS MCP connector is available, you can use it to look (see step 2).

## 1. Look before acting

Run the bundled status report from the repo root. It's read-only:

```sh
.claude/skills/sandbox/scripts/status.sh [identifier]
```

It reports running watchers (identifier, AWS profile, cwd) and the identifier it settled on, from your argument, a running watcher, or the git user's first name in lowercase. It also reports the profile and whether its credentials work, the sandbox root stacks, CDK bootstrap, and whether `amplify_outputs.json` exists and when it was written.

If the user named an identifier, pass it. Otherwise accept the script's choice, but say which identifier you're using. If it found none (git `user.name` isn't set), ask the user. Everyone has to pass `--identifier`, because without it `ampx` names the sandbox after the container's OS user (`vscode`), which is the same for every developer.

## 2. Credentials

Export the profile the report picked for every AWS or `ampx` command (`export AWS_PROFILE=<profile> AWS_REGION=us-west-2`). Claude's shell usually doesn't inherit it from the user's terminal.

- **`credentials=expired`** (SSO): run `aws sso login --profile <profile> --use-device-code` as a background task. A dev container has no browser, so the device-code flow prints a URL and a code. Read them from the task output and give them to the user to open. When the task finishes, run the status report again. A watcher that's already running picks up the refreshed token on its next deploy. If that deploy still fails on credentials, restart the watcher (see 3B).
- **`credentials=none` with no configured profile:** the user has to run `aws configure sso` themselves, because it's interactive. Give them that command and the region (`us-west-2`), then continue once it's done.
- **Several profiles and none chosen:** ask which one.
- **`sso_style=legacy`:** the profile has `sso_start_url` but no `[sso-session]`, so the CLI gets no refresh token. The login lapses silently when the session ends, and every save in a running watcher then fails with `ExpiredToken`. Tell the user once. The fix is to run `aws configure sso` again, give it a session name (any word, e.g. `ampwarden`), and keep the same profile name, so later logins refresh themselves. It's interactive, so the user has to run it. Don't hold up the rest of the work for it.

**Looking while the local login is down.** You don't have to wait for the device-code approval just to see the AWS side. If an AWS MCP connector is available, first check it's the same account: its `sts GetCallerIdentity` must return the report's `profile_account`. If it does, you can use it for read-only calls only, such as listing the sandbox root stacks. If the account differs, or you can't tell, don't use it. Never use the connector to deploy, read secret values, or change or delete anything. `ampx` can't use its credentials anyway, so the user still needs the local login before anything deploys.

## 3. Choose the path

Pick the first case that matches.

### A. A watcher is already running for this identifier: reuse it

Don't start another. A second `ampx sandbox` in the same folder fails with `MultipleSandboxInstancesError`, and the running one may belong to the user's own terminal. The backend has nothing yet that shows in `amplify_outputs.json` which sandbox it came from, so if the file is missing, or another sandbox or branch may have written it, regenerate it:

```sh
AWS_PROFILE=<profile> AWS_REGION=us-west-2 npx ampx generate outputs --stack <root-stack-name>
```

### B. A watcher is running for a different identifier: don't start a second sandbox

This team runs only one sandbox at a time. While any `ampx sandbox` watcher is running, don't start another one, and don't work around that with a git worktree, a second folder, or `--once`. Don't offer to stop the running watcher either. Instead, tell the user which identifier is running, where (pid, and whether it's their terminal or a task of yours), and that the sandbox they asked for can't start until it stops. Then stop and wait. You can still do the parts that don't start a sandbox (credentials, the status report), so it's ready the moment they're free.

If the user then explicitly tells you to stop the running one, it's their call. Wait until it's idle (its log or terminal shows "Watching for file changes", not a deploy in progress), `kill <pid>` the node process, and continue with C or D.

### C. The stack exists but nothing is watching: restart the watcher

The user asked for their sandbox, so restarting the watcher on their existing stack needs no further confirmation. It deploys whatever is in `amplify/` now, the same as running `npm run sandbox` by hand.

Start it as a background task from the repo root:

```sh
AWS_PROFILE=<profile> AWS_REGION=us-west-2 npm run sandbox -- --identifier <identifier>
```

Then wait for the first deploy, preferably with Monitor on the task's output. Watch for `[Sandbox] Watching for file changes...` after the deploy output (success), or a TypeScript or CloudFormation error (failure; the watcher keeps running). `amplify_outputs.json` gets a fresh modification time when the deploy succeeds. A deploy with no backend changes is much quicker than the first one.

The watcher only watches `amplify/`. After an edit to shared code in `src/`, save a file under `amplify/` or restart the watcher to redeploy.

### D. No stack for this identifier: set up a new sandbox

This creates AWS resources and takes several minutes, so confirm first. In a single question, tell the user the identifier, the AWS account and region, and that this runs the first deploy.

Once they agree:

1. **CDK bootstrap.** If the report says `bootstrapped=no`, stop and ask. Bootstrapping is a one-time change to the whole account and region (`npx cdk bootstrap aws://<account>/us-west-2`, or the link `ampx` prints). It isn't part of a sandbox.
2. **Secrets.** The backend uses none today. Check with `grep -rn "secret(" amplify`. If that finds any, the user sets each one in their own terminal with `npx ampx sandbox secret set <NAME> --identifier <identifier>`. Don't read secret values with `ampx sandbox secret get` or `aws ssm get-parameter --with-decryption`.
3. **Deploy:** start the watcher as in C and wait. Check on it occasionally instead of polling tightly.

## 4. Report

End with a short summary:

- the identifier and its root stack,
- whether you reused the sandbox or created it,
- the watcher: whose it is, and the background task id if you started it,
- whether `amplify_outputs.json` was regenerated from the sandbox,
- what the user still has to do, if anything.

If you started the watcher, say that it stops when this Claude session ends. The sandbox itself stays deployed, and `amplify_outputs.json` stays valid. To keep watching after the session, they can run `npm run sandbox -- --identifier <identifier>` in their own terminal, after you stop yours, since only one can run at a time.

## Boundaries

- Don't delete a sandbox (`ampx sandbox delete`). That destroys its data. Leave it to the user, and point them to the README.
- Don't point `amplify_outputs.json` at a branch deployment (`main` or `dev`) unless the user asks for that specifically. Those are deployed by Amplify Hosting and may hold real vault data.
- Run one sandbox watcher at a time (see B). Stop a watcher only if you started it or the user tells you to.
- When a deploy fails, read the watcher's error first. `npm run typecheck` and `npm run synth` reproduce type and synth errors without AWS credentials.
