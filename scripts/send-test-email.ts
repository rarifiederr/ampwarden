// Sends the `test` template through SES with your own AWS credentials, to check that the sender
// identity is verified and SES accepts mail from it. See docs/email.md.
//
// Usage:
//   AMPWARDEN_MAIL_FROM='Ampwarden <no-reply@example.com>' \
//     npx tsx scripts/send-test-email.ts you@example.com [template]
//
// AWS_PROFILE and AWS_REGION choose the account and region, as for any AWS CLI tool. With a
// template name other than `test`, the template is sent with sample data (VAULT_ORIGIN is needed
// for templates with links).
import { mailerFromEnv } from '../src/email/mailer';
import { sampleData } from '../src/email/samples';
import type { TemplateName } from '../src/email/templates';

const [to, templateArg = 'test'] = process.argv.slice(2);
const from = process.env.AMPWARDEN_MAIL_FROM;
if (!to || !from) {
  process.stderr.write(
    'usage: AMPWARDEN_MAIL_FROM=<sender> npx tsx scripts/send-test-email.ts <to> [template]\n',
  );
  process.exit(2);
}
if (!Object.hasOwn(sampleData, templateArg)) {
  process.stderr.write(
    `unknown template ${templateArg}; one of: ${Object.keys(sampleData).join(', ')}\n`,
  );
  process.exit(2);
}
const template = templateArg as TemplateName;

const mailer = mailerFromEnv(
  {
    MAIL_FROM: from,
    ...(process.env.AMPWARDEN_MAIL_CONFIGURATION_SET
      ? { MAIL_CONFIGURATION_SET: process.env.AMPWARDEN_MAIL_CONFIGURATION_SET }
      : {}),
    ...(process.env.VAULT_ORIGIN ? { VAULT_ORIGIN: process.env.VAULT_ORIGIN } : {}),
  },
  { log: (record) => process.stderr.write(`${JSON.stringify(record)}\n`) },
);
const result = await mailer.send(to, template, sampleData[template] as never);
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(result.ok ? 0 : 1);
