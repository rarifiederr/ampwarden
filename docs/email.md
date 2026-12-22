# Email

Ampwarden sends transactional email (registration links, new-device notices, two-step login
codes, invitations, emergency access notices) through Amazon SES v2 from the router Lambdas.
The code is in `src/email/`; the deploy wiring is in `amplify/custom/email.ts`.

## Configuration

Settings are read when the backend is synthesized, from the environment of the deploy, so no
address is committed to the repository:

| Variable                           | Required | Meaning                                                                                                   |
| ---------------------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `AMPWARDEN_MAIL_FROM`              | no       | Sender, `no-reply@example.com` or `Ampwarden <no-reply@example.com>`. Unset: email is disabled.           |
| `AMPWARDEN_MAIL_CONFIGURATION_SET` | no       | SES configuration set to send with, for event publishing (for example bounces and complaints to SNS).     |
| `VAULT_ORIGIN`                     | no       | Web vault origin used in links (set by the CloudFront work, #22). Unset: emails with links aren't sent. |

For branch deployments, set them as Amplify Hosting environment variables for the branch. For
a sandbox, export them in the shell that runs `npx ampx sandbox`.

With a sender set, each router Lambda gets `MAIL_FROM` (and `MAIL_CONFIGURATION_SET`) and an IAM
statement allowing `ses:SendEmail` on the sender's domain identity (and the configuration set)
only, with `ses:FromAddress` fixed to that address. Without one, nothing is granted, every send
reports `disabled`, and the deploy still works. A malformed sender fails the synth.

## SES prerequisites (AWS account owner)

In the account and region the backend deploys to:

1. The sender's domain is a verified SES identity (DKIM records in Route 53).
2. The account is out of the SES sandbox, or every recipient is verified.
3. Bounce and complaint handling: SES's account-level suppression list keeps sending to bounced
   or complaining addresses from being retried. To also receive the events, attach the existing
   SNS topic to the identity's feedback notifications or to a configuration set named in
   `AMPWARDEN_MAIL_CONFIGURATION_SET`.

## Behavior

- `Mailer.send()` never throws and never retries a message; it returns a result such as
  `{ ok: false, reason: 'send-failed' }`. Callers carry on, so a mail problem never blocks a login
  or registration response. The SES client makes at most two attempts with short timeouts.
- Logs name the template, the SES message id or the error class, never addresses, tokens or
  content.
- Recipient domains are converted to punycode; addresses with a non-ASCII local part, which SES
  can't deliver, are refused.
- Templates are TypeScript in `src/email/templates.ts`, rendered to a plain-text and an HTML body
  by `src/email/layout.ts`, which escapes every value. Links into the web vault use the routes and
  parameters Vaultwarden uses (`src/mail.rs`).

## Sending a test email

With AWS credentials for the account (`AWS_PROFILE`, `AWS_REGION`):

```sh
AMPWARDEN_MAIL_FROM='Ampwarden <no-reply@example.com>' \
  npx tsx scripts/send-test-email.ts you@example.com            # the test template
VAULT_ORIGIN=https://vault.example.com AMPWARDEN_MAIL_FROM=... \
  npx tsx scripts/send-test-email.ts you@example.com orgInvite  # any template, with sample data
```

It prints the result, for example `{"ok":true,"messageId":"..."}`. This checks the identity and
SES access with your own credentials; the Lambda role's narrower grant is checked by the synth
tests and exercised by the first feature that sends mail.
