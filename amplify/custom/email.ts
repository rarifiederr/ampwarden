import { Stack } from 'aws-cdk-lib';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { parseSender } from '../../src/email/address';

/**
 * Email settings, read when the backend is synthesized. They come from the environment of the
 * deploy (Amplify Hosting environment variables for branches, the shell for a sandbox), so no
 * address is committed. See docs/email.md.
 */
export interface EmailSettings {
  /** `AMPWARDEN_MAIL_FROM`: `no-reply@example.com` or `Name <no-reply@example.com>`. */
  from?: string;
  /** `AMPWARDEN_MAIL_CONFIGURATION_SET`: optional SES configuration set for event publishing. */
  configurationSet?: string;
}

export function emailSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): EmailSettings {
  const from = env.AMPWARDEN_MAIL_FROM?.trim();
  const configurationSet = env.AMPWARDEN_MAIL_CONFIGURATION_SET?.trim();
  return {
    ...(from ? { from } : {}),
    ...(configurationSet ? { configurationSet } : {}),
  };
}

interface MailingFunction {
  addEnvironment(key: string, value: string): void;
  resources: { lambda: IFunction };
}

/**
 * Lets the given Lambdas send email: sets `MAIL_FROM` (and `MAIL_CONFIGURATION_SET`) and grants
 * `ses:SendEmail` on the sender's domain or address identity only, from that exact address. Without a
 * sender, nothing is granted and the Mailer stays disabled, so deploys work before SES is set up.
 */
export function configureEmail(functions: MailingFunction[], settings: EmailSettings): void {
  if (!settings.from) {
    return;
  }
  const sender = parseSender(settings.from);
  if (
    settings.configurationSet !== undefined &&
    !/^[A-Za-z0-9_-]{1,64}$/.test(settings.configurationSet)
  ) {
    throw new Error('AMPWARDEN_MAIL_CONFIGURATION_SET is not a valid configuration set name.');
  }
  for (const fn of functions) {
    const stack = Stack.of(fn.resources.lambda);
    // SES authorizes against whichever identity verifies the sender: the domain, or the address
    // itself when that is verified as an email identity. ses:FromAddress pins the address.
    const resources = [
      stack.formatArn({ service: 'ses', resource: 'identity', resourceName: sender.domain }),
      stack.formatArn({ service: 'ses', resource: 'identity', resourceName: sender.address }),
      ...(settings.configurationSet
        ? [
            stack.formatArn({
              service: 'ses',
              resource: 'configuration-set',
              resourceName: settings.configurationSet,
            }),
          ]
        : []),
    ];
    fn.addEnvironment('MAIL_FROM', settings.from);
    if (settings.configurationSet) {
      fn.addEnvironment('MAIL_CONFIGURATION_SET', settings.configurationSet);
    }
    fn.resources.lambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ses:SendEmail'],
        resources,
        conditions: { StringEquals: { 'ses:FromAddress': sender.address } },
      }),
    );
  }
}
