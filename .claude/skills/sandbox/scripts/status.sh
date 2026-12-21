#!/usr/bin/env bash
# Read-only report on the Amplify Gen 2 sandbox state for this repo.
# Usage: status.sh [identifier]
# Changes nothing locally or in AWS. Prints no credentials.
set -uo pipefail

REGION=${AWS_REGION:-us-west-2}

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "error: not inside the ampwarden git repo"; exit 1; }
cd "$ROOT" || exit 1
NAMESPACE=$(node -p "require('./package.json').name" 2>/dev/null || echo ampwarden)

section() { printf '\n== %s ==\n' "$1"; }

# --- Watchers -------------------------------------------------------------
section "Watchers (running 'ampx sandbox' processes)"
WATCH_ID=""; WATCH_PROFILE=""; WATCHERS=0
# The node process is the real watcher; skip shell and npm wrappers, and secret/delete subcommands.
while read -r pid args; do
  [[ -z "$pid" ]] && continue
  [[ "$args" =~ ^([^ ]*/)?node\ .*ampx\ sandbox ]] || continue
  [[ "$args" =~ sandbox\ (secret|delete|seed) ]] && continue
  id=$(sed -nE 's/.*--identifier[ =]([^ ]+).*/\1/p' <<<"$args")
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || echo "?")
  prof=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^AWS_PROFILE=//p')
  etime=$(ps -o etime= -p "$pid" | tr -d ' ')
  echo "pid=$pid identifier=${id:-<none: defaults to OS user>} profile=${prof:-<env default>} uptime=$etime cwd=$cwd"
  WATCHERS=$((WATCHERS + 1))
  [[ -z "$WATCH_ID" ]] && { WATCH_ID=$id; WATCH_PROFILE=$prof; }
done < <(pgrep -af 'ampx sandbox' || true)
[[ $WATCHERS -eq 0 ]] && echo "none"

# --- Identifier -----------------------------------------------------------
section "Identifier"
if [[ -n "${1:-}" ]]; then IDENT=$1; SRC="argument"
elif [[ -n "$WATCH_ID" ]]; then IDENT=$WATCH_ID; SRC="running watcher"
else IDENT=$(git config user.name | awk '{print tolower($1)}'); SRC="git user first name"; fi
echo "identifier=${IDENT:-<none: git user.name is not set, so ask the user>} (from $SRC)"

# --- AWS profile and credentials -------------------------------------------
section "AWS credentials"
PROFILES=$(sed -nE 's/^\[profile ([^]]+)\]/\1/p' ~/.aws/config 2>/dev/null | tr '\n' ' ')
if [[ -n "${AWS_PROFILE:-}" ]]; then PROFILE=$AWS_PROFILE; PSRC="AWS_PROFILE in this shell"
elif [[ -n "$WATCH_PROFILE" ]]; then PROFILE=$WATCH_PROFILE; PSRC="running watcher's environment"
elif [[ $(wc -w <<<"$PROFILES") -eq 1 ]]; then PROFILE=${PROFILES// /}; PSRC="only profile in ~/.aws/config"
else PROFILE=""; PSRC="ambiguous"; fi
echo "configured_profiles=${PROFILES:-<none>}"
echo "profile=${PROFILE:-<none chosen>} (from $PSRC)"
if [[ -n "$PROFILE" ]]; then
  # The profile's block in ~/.aws/config, up to the next [section].
  block=$(awk -v p="[profile $PROFILE]" '$0==p{f=1;next} /^\[/{f=0} f' ~/.aws/config 2>/dev/null)
  acct=$(sed -nE 's/^\s*sso_account_id\s*=\s*([0-9]+).*/\1/p' <<<"$block")
  echo "profile_account=${acct:-<not in config>}"
  if grep -qE '^\s*sso_session\s*=' <<<"$block"; then echo "sso_style=sso-session (token refreshes itself)"
  elif grep -qE '^\s*sso_start_url\s*=' <<<"$block"; then echo "sso_style=legacy (no refresh token: login lapses with no warning)"
  else echo "sso_style=not SSO"; fi
fi

CREDS=none
AWSP=(--region "$REGION")
[[ -n "$PROFILE" ]] && AWSP+=(--profile "$PROFILE")
if out=$(aws sts get-caller-identity "${AWSP[@]}" --query '[Account,Arn]' --output text 2>&1); then
  CREDS=ok; echo "credentials=ok account_arn=$out"
else
  if grep -qiE 'sso.*(expired|invalid)|token.*expired|refresh' <<<"$out"; then CREDS=expired; else CREDS=none; fi
  echo "credentials=$CREDS"
  echo "aws_error=$(tail -1 <<<"$out")"
fi

# --- AWS-side state (only with valid credentials) --------------------------
STACK=""
if [[ "$CREDS" == ok ]]; then
  section "Sandbox stacks in $REGION (root stacks for namespace '$NAMESPACE')"
  aws cloudformation list-stacks "${AWSP[@]}" \
    --query "StackSummaries[?ParentId==null && StackStatus!='DELETE_COMPLETE' && starts_with(StackName,'amplify-${NAMESPACE}-') && contains(StackName,'-sandbox-')].[StackName,StackStatus,LastUpdatedTime||CreationTime]" \
    --output text 2>&1 | sed 's/\t/  /g' || true
  [[ -n "$IDENT" ]] && STACK=$(aws cloudformation list-stacks "${AWSP[@]}" \
    --query "StackSummaries[?ParentId==null && StackStatus!='DELETE_COMPLETE' && starts_with(StackName,'amplify-${NAMESPACE}-${IDENT}-sandbox-')].StackName | [0]" \
    --output text 2>/dev/null)
  [[ "$STACK" == None ]] && STACK=""
  echo "stack_for_identifier=${STACK:-<none>}"

  section "CDK bootstrap"
  if v=$(aws ssm get-parameter "${AWSP[@]}" --name /cdk-bootstrap/hnb659fds/version --query Parameter.Value --output text 2>/dev/null); then
    echo "bootstrapped=yes version=$v"
  else echo "bootstrapped=no"; fi
else
  section "Sandbox stacks, bootstrap"
  echo "skipped: no valid AWS credentials"
fi

# --- amplify_outputs.json ---------------------------------------------------
section "amplify_outputs.json"
if [[ -f amplify_outputs.json ]]; then
  echo "exists=yes modified=$(date -r amplify_outputs.json '+%F %T')"
else
  echo "exists=no"
fi
