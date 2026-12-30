# Monitoring, alarms and cost guardrails

Each deployment (a sandbox, staging, production) gets its own CloudWatch alarms, a dashboard
and an SNS topic that every alarm notifies. A monthly AWS Budget is optional. All of it is
defined in `amplify/custom/monitoring.ts` (#53).

## Settings

Like the email settings (`docs/email.md`), these are read when the backend is synthesized: set
them per branch as Amplify Hosting environment variables, or in the shell for a sandbox.

| Variable                       | Required | What it does                                                                                                       |
| ------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `AMPWARDEN_ALERT_EMAIL`        | no       | Subscribes this address to the alert topic. SNS sends a confirmation mail first; nothing arrives until it's confirmed. |
| `AMPWARDEN_MONTHLY_BUDGET_USD` | no       | Creates a monthly cost budget of this many US dollars (for example `10` or `12.50`) that notifies the alert topic. |

With `AMPWARDEN_ALERT_EMAIL` unset the alarms still exist and show their state in the
CloudWatch console, but notify no one. The synth prints a warning, and `amplify_outputs.json`
says so under `custom.alerts.notifies`.

A malformed value fails the synth, so a typo stops the deploy rather than silencing alerts.

**Set the budget on one deployment only.** An AWS Budget covers the whole account's spend, not
one stack, so staging and production in the same account would otherwise create two budgets
for the same money. The reference deployment sets it on `main`.

## Alarms

Every alarm uses a 5-minute period (SES: 1 hour), fires at or above its threshold, treats
missing data as fine (no traffic means nothing is failing), and notifies the topic both when it
fires and when it recovers. Thresholds live in `THRESHOLDS` in `amplify/custom/monitoring.ts`.

| Alarm                    | Metric                                                                  | Fires at          |
| ------------------------ | ----------------------------------------------------------------------- | ----------------- |
| `ServerErrorsAlarm`      | HTTP API `5xx`, summed                                                  | 5 in 5 minutes    |
| `LambdaErrorsAlarm`      | `Errors` of the identity, api and icons Lambdas, summed                 | 1 in 5 minutes    |
| `LambdaThrottlesAlarm`   | `Throttles` of the same Lambdas, summed                                 | 1 in 5 minutes    |
| `DynamoThrottlesAlarm`   | the table's `ReadThrottleEvents` + `WriteThrottleEvents`                | 1 in 5 minutes    |
| `FailedLoginsAlarm`      | rejected logins, from a metric filter on the identity Lambda's logs     | 20 in 5 minutes   |
| `SesBounceRateAlarm`     | `AWS/SES` `Reputation.BounceRate` (account-wide), only with mail set up | 5%                |
| `SesComplaintRateAlarm`  | `AWS/SES` `Reputation.ComplaintRate` (account-wide), only with mail set up | 0.1%           |

Why these:

- **5xx as a count, not a percentage.** A household deployment sees a few requests a minute,
  so a percentage swings wildly; five server errors in five minutes is worth a look at any
  scale.
- **Lambda errors at 1.** The routers turn handler exceptions into Bitwarden-shaped 500s, which
  the 5xx alarm counts. A Lambda error is a crash, a timeout or running out of memory, which
  should never happen.
- **Rejected logins** are the router's request log lines for `POST /identity/connect/token`
  answered with 400, which is how the token endpoint rejects a wrong password, a bad refresh
  token or a missing two-step code. Clients retry a little, so the threshold is well above one
  person mistyping a password. The metric is in the namespace `Ampwarden/<stack name>`, one per
  deployment.
- **SES** reviews an account at a 5% bounce rate or a 0.1% complaint rate and can pause sending
  above those. The metrics are per account and region, so every deployment that sends mail
  watches the same numbers.

## Logs

- The routers write one JSON record per request (`src/http/log.ts`): method, path, status,
  latency, request id and the `Device-Type`, `Bitwarden-Client-Name` and
  `Bitwarden-Client-Version` headers. Errors add their class name and stack frames, never their
  message. Bodies, query strings and other headers are never logged; `test/handlers.test.ts`
  checks each Lambda.
- The Lambdas use Lambda's JSON log format, which nests each record under `message`. Query it in
  CloudWatch Logs Insights with, for example:

  ```
  fields @timestamp, message.method, message.path, message.status, message.clientName
  | filter message.type = "request" and message.status >= 500
  | sort @timestamp desc
  ```

- Log groups keep 30 days (`retention: '1 month'` in each function's `resource.ts`).

## Dashboard

Each deployment's dashboard (CloudFormation names it `Dashboard…`) shows HTTP API requests, 4xx and 5xx, latency (p50 and
p99), Lambda duration, errors and throttles, DynamoDB consumed capacity and throttles, rejected
logins and, with mail set up, the SES reputation rates.

## Cost

At list prices in `us-west-2`: each alarm costs $0.10 a month per metric it reads, and the
Lambda alarms read three each and the DynamoDB alarm two, so a deployment's alarms read 10
metrics (12 with mail), about $1.00–$1.20 a month. The account's first 10 alarm metrics are free. The first three dashboards
per account are free, and the first two budgets are free. The metric filter is free; its metric
is a custom metric, $0.30 a month.

## Testing the alerts

These need a deployed environment and its credentials, so they're done by hand (the acceptance
criteria of #53):

1. Set `AMPWARDEN_ALERT_EMAIL` on the branch, redeploy, and confirm the subscription from the
   mail SNS sends.
2. Force an alarm and check that the mail arrives, then that the recovery mail follows:

   ```sh
   aws cloudwatch describe-alarms --alarm-name-prefix amplify- \
     --query 'MetricAlarms[].AlarmName' --output text
   aws cloudwatch set-alarm-state --alarm-name <ServerErrorsAlarm's name> \
     --state-value ALARM --state-reason 'Testing Ampwarden alerts'
   ```

   `set-alarm-state` tests the notification path; the alarm returns to OK at its next
   evaluation. To exercise the metric end to end instead, deploy a sandbox and send it a request
   that fails.
3. For the budget, set `AMPWARDEN_MONTHLY_BUDGET_USD` to a figure below this month's spend so far
   (for example `0.01`), redeploy, and wait for the Budgets mail. AWS Budgets updates a few times
   a day, so this can take hours. Then set it back.
