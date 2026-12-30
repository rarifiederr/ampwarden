import { App, Stack } from 'aws-cdk-lib';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import { configureEmail, emailSettingsFromEnv } from '../amplify/custom/email';

function fakeFunction() {
  const stack = new Stack(new App(), 'test');
  const lambda = new LambdaFunction(stack, 'fn', {
    runtime: Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => {}'),
  });
  return {
    addEnvironment: (key: string, value: string) => lambda.addEnvironment(key, value),
    resources: { lambda },
  };
}

describe('emailSettingsFromEnv', () => {
  it('reads and trims the two settings, dropping blank ones', () => {
    expect(emailSettingsFromEnv({})).toEqual({});
    expect(
      emailSettingsFromEnv({ AMPWARDEN_MAIL_FROM: ' ', AMPWARDEN_MAIL_CONFIGURATION_SET: '' }),
    ).toEqual({});
    expect(
      emailSettingsFromEnv({
        AMPWARDEN_MAIL_FROM: ' a@example.test ',
        AMPWARDEN_MAIL_CONFIGURATION_SET: ' events ',
      }),
    ).toEqual({ from: 'a@example.test', configurationSet: 'events' });
  });
});

describe('configureEmail', () => {
  it('refuses a configuration set name SES would not accept', () => {
    expect(() =>
      configureEmail([fakeFunction()], { from: 'a@example.test', configurationSet: 'bad name/*' }),
    ).toThrow('AMPWARDEN_MAIL_CONFIGURATION_SET');
  });

  it('does nothing without a sender', () => {
    const fn = fakeFunction();
    configureEmail([fn], { configurationSet: 'events' });
    expect(fn.resources.lambda.role?.node.tryFindChild('DefaultPolicy')).toBeUndefined();
  });
});
