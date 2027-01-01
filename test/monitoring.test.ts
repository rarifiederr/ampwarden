import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { HttpApi } from 'aws-cdk-lib/aws-apigatewayv2';
import { AttributeType, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  alertRecipients,
  defineMonitoring,
  FAILED_LOGIN_PATTERN,
  monitoringSettingsFromEnv,
  THRESHOLDS,
  type MonitoringSettings,
} from '../amplify/custom/monitoring';
import { createRouter, LOGIN_FAILURES, type LogRecord } from '../src/http';

function build(settings: MonitoringSettings, options: { email?: boolean; key?: boolean } = {}) {
  const app = new App();
  const stack = new Stack(app, 'monitoring', {
    env: { account: '111111111111', region: 'us-west-2' },
  });
  const fn = (id: string) =>
    new LambdaFunction(stack, id, {
      runtime: Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: Code.fromInline('exports.handler = async () => {}'),
    });
  const table = new Table(stack, 'Table', {
    partitionKey: { name: 'pk', type: AttributeType.STRING },
  });
  const topicKey = options.key ? new Key(stack, 'TopicKey') : undefined;
  const monitoring = defineMonitoring(
    stack,
    {
      functions: { identity: fn('identity'), api: fn('api'), icons: fn('icons') },
      httpApi: new HttpApi(stack, 'HttpApi'),
      table,
      tableIndexes: ['gsi1', 'gsi2'],
      email: options.email ?? false,
      ...(topicKey ? { topicKey } : {}),
    },
    settings,
  );
  return { stack, monitoring, template: Template.fromStack(stack) };
}

type MetricQuery = {
  Expression?: string;
  MetricStat?: {
    Metric: { MetricName: string; Dimensions?: { Name: string }[] };
    Stat: string;
  };
};
type AlarmProps = { Threshold?: number; Metrics?: MetricQuery[]; MetricName?: string };

/** The one alarm whose metrics mention `metricName`. */
function alarmFor(template: Template, metricName: string): AlarmProps {
  const matches = Object.values(template.findResources('AWS::CloudWatch::Alarm')).filter((a) =>
    JSON.stringify(a).includes(`"MetricName":"${metricName}"`),
  );
  expect(matches).toHaveLength(1);
  return matches[0]?.Properties as AlarmProps;
}

const topicRef = { Ref: Match.stringLikeRegexp('^AlertTopic') };
const partitionArn = (rest: string) => ({
  'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, rest]],
});

/** `MetricName:Dimension,…` of a metric query. */
const metricWithDimensions = (m: MetricQuery) =>
  `${m.MetricStat?.Metric.MetricName}:${(m.MetricStat?.Metric.Dimensions ?? [])
    .map((d) => d.Name)
    .join(',')}`;

/** A budget notification at 100% to the alert topic. */
const budgetNotification = (type: string) => ({
  Notification: {
    NotificationType: type,
    ComparisonOperator: 'GREATER_THAN',
    Threshold: 100,
    ThresholdType: 'PERCENTAGE',
  },
  Subscribers: [{ SubscriptionType: 'SNS', Address: topicRef }],
});

/** The router's record for a token request, as Lambda's JSON log format writes it. */
async function loggedTokenRequest(loginFailure?: string) {
  const records: LogRecord[] = [];
  const app = createRouter({ basePath: '/identity', log: (r) => records.push(r) });
  app.post('/connect/token', (c) => {
    if (loginFailure !== undefined) c.set('loginFailure', loginFailure as never);
    return c.json({ error: 'invalid_grant' }, 400);
  });
  await app.request('/identity/connect/token', { method: 'POST' });
  expect(records).toHaveLength(1);
  return { timestamp: '2026-12-30T00:00:00.000Z', level: 'INFO', message: records[0] };
}

/**
 * A small evaluator for the subset of CloudWatch Logs JSON filter syntax the failed-login pattern
 * uses: `{ … }`, `&&`, `||`, parentheses and `$.a.b = "string"`. Unsupported syntax throws.
 */
function matchesFilter(pattern: string, event: unknown): boolean {
  const tokens = pattern.match(/\$(?:\.\w+)+|"[^"]*"|&&|\|\||[(){}=]/g) ?? [];
  expect(tokens.join('').replaceAll(/\s/g, '')).toBe(pattern.replaceAll(/\s/g, ''));
  let i = 0;
  const next = () => tokens[i++];
  const expectToken = (t: string) => {
    if (next() !== t) throw new Error(`expected ${t} at token ${i - 1}`);
  };
  const lookup = (path: string) =>
    path
      .slice(2)
      .split('.')
      .reduce<unknown>((v, key) => (v as Record<string, unknown> | undefined)?.[key], event);
  const primary = (): boolean => {
    const t = next();
    if (t === '(') {
      const v = or();
      expectToken(')');
      return v;
    }
    if (!t?.startsWith('$.')) throw new Error(`unexpected ${t}`);
    expectToken('=');
    const value = next();
    if (!value?.startsWith('"')) throw new Error('only string comparisons are supported');
    return lookup(t) === value.slice(1, -1);
  };
  const and = (): boolean => {
    let v = primary();
    while (tokens[i] === '&&') {
      i++;
      v = primary() && v;
    }
    return v;
  };
  const or = (): boolean => {
    let v = and();
    while (tokens[i] === '||') {
      i++;
      v = and() || v;
    }
    return v;
  };
  expectToken('{');
  const result = or();
  expectToken('}');
  expect(i).toBe(tokens.length);
  return result;
}

describe('monitoringSettingsFromEnv', () => {
  it('reads and trims both settings, dropping blank ones', () => {
    expect(monitoringSettingsFromEnv({})).toEqual({});
    expect(
      monitoringSettingsFromEnv({ AMPWARDEN_ALERT_EMAIL: ' ', AMPWARDEN_MONTHLY_BUDGET_USD: '' }),
    ).toEqual({});
    expect(
      monitoringSettingsFromEnv({
        AMPWARDEN_ALERT_EMAIL: ' ops@example.test ',
        AMPWARDEN_MONTHLY_BUDGET_USD: ' 12.50 ',
      }),
    ).toEqual({ alertEmail: 'ops@example.test', monthlyBudgetUsd: 12.5 });
  });

  it.each([
    'ops',
    'ops@example',
    'two words@example.test',
    'a@b@example.test',
    'ops@example.test x',
    `${'a'.repeat(242)}@example.test`,
  ])('refuses the alert address %j', (value) => {
    expect(() => monitoringSettingsFromEnv({ AMPWARDEN_ALERT_EMAIL: value })).toThrow(
      'AMPWARDEN_ALERT_EMAIL',
    );
  });

  it('accepts a 254-character address and a seven-digit budget', () => {
    const longest = `${'a'.repeat(241)}@example.test`;
    expect(longest).toHaveLength(254);
    expect(
      monitoringSettingsFromEnv({
        AMPWARDEN_ALERT_EMAIL: longest,
        AMPWARDEN_MONTHLY_BUDGET_USD: '1234567',
      }),
    ).toEqual({ alertEmail: longest, monthlyBudgetUsd: 1_234_567 });
  });

  it.each(['0', '-5', 'ten', '1e3', '12.345', 'Infinity', '0.00', '12345678'])(
    'refuses the budget %j',
    (value) => {
      expect(() => monitoringSettingsFromEnv({ AMPWARDEN_MONTHLY_BUDGET_USD: value })).toThrow(
        'AMPWARDEN_MONTHLY_BUDGET_USD',
      );
    },
  );
});

describe('THRESHOLDS', () => {
  it('are the numbers docs/monitoring.md and the PR promise', () => {
    expect(THRESHOLDS).toEqual({
      serverErrors: 5,
      lambdaErrors: 1,
      lambdaThrottles: 1,
      dynamoThrottles: 1,
      failedLogins: 20,
      failedLoginsHourly: 100,
      sesBounceRate: 0.05,
      sesComplaintRate: 0.001,
    });
  });
});

describe('alertRecipients', () => {
  it('says whether anyone is notified, without the address', () => {
    expect(alertRecipients({})).toBe('nobody: AMPWARDEN_ALERT_EMAIL is not set');
    const configured = alertRecipients({ alertEmail: 'ops@example.test' });
    expect(configured).toContain('AMPWARDEN_ALERT_EMAIL');
    expect(configured).not.toContain('nobody');
    expect(configured).not.toContain('ops@');
  });
});

describe('defineMonitoring', () => {
  it('creates the alarms, each notifying the topic on alarm and on recovery', () => {
    const { template, monitoring } = build({ alertEmail: 'ops@example.test' });
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    expect(Object.keys(alarms)).toHaveLength(6);
    expect(monitoring.alarms).toHaveLength(6);
    template.allResourcesProperties('AWS::CloudWatch::Alarm', {
      AlarmActions: [topicRef],
      OKActions: [topicRef],
      TreatMissingData: 'notBreaching',
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
    });
  });

  it('alarms on HTTP API 5xx responses', () => {
    const { template } = build({});
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/ApiGateway',
      MetricName: '5xx',
      Statistic: 'Sum',
      Period: 300,
      Threshold: THRESHOLDS.serverErrors,
      Dimensions: [{ Name: 'ApiId', Value: Match.anyValue() }],
    });
  });

  it.each([
    ['Errors', THRESHOLDS.lambdaErrors],
    ['Throttles', THRESHOLDS.lambdaThrottles],
  ])('alarms on Lambda %s summed over every router', (metricName, threshold) => {
    const alarm = alarmFor(build({}).template, metricName);
    expect(alarm.Threshold).toBe(threshold);
    const metrics = alarm.Metrics ?? [];
    const stats = metrics.filter((m) => m.MetricStat);
    expect(stats).toHaveLength(3);
    for (const m of stats) {
      expect(m.MetricStat?.Metric.MetricName).toBe(metricName);
      expect(m.MetricStat?.Stat).toBe('Sum');
    }
    expect(metrics.find((m) => m.Expression)?.Expression?.split(' + ')).toHaveLength(3);
  });

  it('alarms on read and write throttles of the table and of each index', () => {
    const alarm = alarmFor(build({}).template, 'ReadThrottleEvents');
    expect(alarm.Threshold).toBe(THRESHOLDS.dynamoThrottles);
    const metrics = alarm.Metrics ?? [];
    const stats = metrics.filter((m) => m.MetricStat);
    expect(stats.map(metricWithDimensions).toSorted()).toEqual(
      [
        'ReadThrottleEvents:TableName',
        'WriteThrottleEvents:TableName',
        ...['gsi1', 'gsi2'].flatMap(() => [
          'ReadThrottleEvents:GlobalSecondaryIndexName,TableName',
          'WriteThrottleEvents:GlobalSecondaryIndexName,TableName',
        ]),
      ].toSorted(),
    );
    expect(JSON.stringify(stats)).toContain('"gsi1"');
    expect(JSON.stringify(stats)).toContain('"gsi2"');
    for (const m of stats) {
      expect(m.MetricStat?.Stat).toBe('Sum');
    }
    expect(metrics.find((m) => m.Expression)?.Expression?.split(' + ')).toHaveLength(6);
  });

  it('counts rejected logins from the identity log group in a per-deployment namespace', () => {
    const { template, stack } = build({});
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: FAILED_LOGIN_PATTERN,
      LogGroupName: {
        'Fn::GetAtt': [Match.stringLikeRegexp('^identityLogRetention'), 'LogGroupName'],
      },
      MetricTransformations: [
        {
          MetricName: 'FailedLogins',
          MetricNamespace: `Ampwarden/${stack.stackName}`,
          MetricValue: '1',
        },
      ],
    });
    for (const [period, threshold] of [
      [300, THRESHOLDS.failedLogins],
      [3600, THRESHOLDS.failedLoginsHourly],
    ] as const) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        MetricName: 'FailedLogins',
        Namespace: `Ampwarden/${stack.stackName}`,
        Statistic: 'Sum',
        Period: period,
        Threshold: threshold,
      });
    }
  });

  it('adds the SES reputation alarms only when this deployment sends mail', () => {
    expect(JSON.stringify(build({}).template.toJSON())).not.toContain('AWS/SES');
    const { template } = build({}, { email: true });
    expect(Object.keys(template.findResources('AWS::CloudWatch::Alarm'))).toHaveLength(8);
    for (const [metricName, threshold] of [
      ['Reputation.BounceRate', THRESHOLDS.sesBounceRate],
      ['Reputation.ComplaintRate', THRESHOLDS.sesComplaintRate],
    ] as const) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/SES',
        MetricName: metricName,
        Statistic: 'Maximum',
        Period: 3600,
        Threshold: threshold,
      });
    }
  });

  it('subscribes the alert address to the topic', () => {
    const { template } = build({ alertEmail: 'ops@example.test' });
    template.resourceCountIs('AWS::SNS::Subscription', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.test',
    });
  });

  it('subscribes no one without an alert address, and warns at synth', () => {
    const { template, stack } = build({});
    template.resourceCountIs('AWS::SNS::Subscription', 0);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
    Annotations.fromStack(stack).hasWarning(
      '*',
      Match.stringLikeRegexp('AMPWARDEN_ALERT_EMAIL is not set'),
    );
  });

  it('does not warn when an alert address is set', () => {
    const { stack } = build({ alertEmail: 'ops@example.test' });
    Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp('AMPWARDEN_ALERT_EMAIL'));
  });

  it('defines a dashboard', () => {
    const { template } = build({});
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
  });

  it('creates no budget unless one is set', () => {
    const { template } = build({ alertEmail: 'ops@example.test' });
    template.resourceCountIs('AWS::Budgets::Budget', 0);
    expect(JSON.stringify(template.toJSON())).not.toContain('budgets.amazonaws.com');
  });

  it.each([{}, { monthlyBudgetUsd: 15 }])(
    'lets CloudWatch alarms of this account publish, and requires TLS (%j)',
    (settings) => {
      const { template } = build(settings);
      template.resourceCountIs('AWS::SNS::TopicPolicy', 1);
      template.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Action: 'sns:Publish',
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
            {
              Sid: 'AllowCloudWatchAlarms',
              Effect: 'Allow',
              Principal: { Service: 'cloudwatch.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: topicRef,
              Condition: {
                StringEquals: { 'aws:SourceAccount': '111111111111' },
                ArnLike: {
                  'aws:SourceArn': partitionArn(':cloudwatch:us-west-2:111111111111:alarm:*'),
                },
              },
            },
          ]),
        },
      });
    },
  );

  it('creates a monthly cost budget notifying the topic on actual and forecast spend', () => {
    const { template } = build({ monthlyBudgetUsd: 15 });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 15, Unit: 'USD' } },
      NotificationsWithSubscribers: [
        budgetNotification('ACTUAL'),
        budgetNotification('FORECASTED'),
      ],
    });
    // Created only once the topic policy lets Budgets publish.
    const budget = Object.values(template.findResources('AWS::Budgets::Budget'))[0] as {
      DependsOn?: string[];
    };
    expect(budget.DependsOn).toEqual([expect.stringMatching(/^AlertTopicPolicy/)]);
  });

  it("lets this account's budgets publish to the topic", () => {
    const { template } = build({ monthlyBudgetUsd: 15 });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: 'AllowBudgets',
            Effect: 'Allow',
            Principal: { Service: 'budgets.amazonaws.com' },
            Action: 'sns:Publish',
            Resource: topicRef,
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111111111111' },
              ArnLike: { 'aws:SourceArn': partitionArn(':budgets::111111111111:budget/*') },
            },
          },
        ]),
      },
    });
  });

  it('leaves the topic without a key by default, since aws/sns would block CloudWatch', () => {
    const { template } = build({});
    template.hasResourceProperties('AWS::SNS::Topic', {
      KmsMasterKeyId: Match.absent(),
    });
  });

  it('encrypts the topic with a given key and lets CloudWatch and Budgets use it', () => {
    const { template } = build({}, { key: true });
    template.hasResourceProperties('AWS::SNS::Topic', {
      KmsMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^TopicKey'), 'Arn'] },
    });
    const key = Object.values(template.findResources('AWS::KMS::Key'))[0];
    const statements = (
      key?.Properties?.KeyPolicy as
        { Statement?: { Principal?: { Service?: string } }[] } | undefined
    )?.Statement;
    for (const [service, sourceArn] of [
      ['cloudwatch.amazonaws.com', ':cloudwatch:us-west-2:111111111111:alarm:*'],
      ['budgets.amazonaws.com', ':budgets::111111111111:budget/*'],
    ]) {
      expect(statements).toContainEqual(
        expect.objectContaining({
          Effect: 'Allow',
          Principal: { Service: service },
          Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
          Condition: {
            StringEquals: { 'aws:SourceAccount': '111111111111' },
            ArnLike: { 'aws:SourceArn': partitionArn(sourceArn ?? '') },
          },
        }),
      );
    }
  });

  it('refuses an imported topic key, whose policy it could not change', () => {
    const stack = new Stack(new App(), 'imported', {
      env: { account: '111111111111', region: 'us-west-2' },
    });
    const fn = new LambdaFunction(stack, 'identity', {
      runtime: Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: Code.fromInline('exports.handler = async () => {}'),
    });
    expect(() =>
      defineMonitoring(
        stack,
        {
          functions: { identity: fn },
          httpApi: new HttpApi(stack, 'HttpApi'),
          table: new Table(stack, 'Table', {
            partitionKey: { name: 'pk', type: AttributeType.STRING },
          }),
          tableIndexes: [],
          email: false,
          topicKey: Key.fromKeyArn(
            stack,
            'Imported',
            'arn:aws:kms:us-west-2:111111111111:key/00000000-0000-0000-0000-000000000000',
          ),
        },
        {},
      ),
    ).toThrow('created in this app');
  });
});

describe('the failed-login metric filter', () => {
  it.each(LOGIN_FAILURES)('counts a login rejected for %s', async (reason) => {
    const event = await loggedTokenRequest(reason);
    expect(event.message).toMatchObject({ status: 400, loginFailure: reason });
    expect(matchesFilter(FAILED_LOGIN_PATTERN, event)).toBe(true);
  });

  it('does not count a 400 without a reason, such as a two-step challenge', async () => {
    const event = await loggedTokenRequest();
    expect(event.message).not.toHaveProperty('loginFailure');
    expect(matchesFilter(FAILED_LOGIN_PATTERN, event)).toBe(false);
  });

  it('does not log a reason outside the known list', async () => {
    const event = await loggedTokenRequest('S3CRET-password');
    expect(JSON.stringify(event)).not.toContain('S3CRET');
    expect(matchesFilter(FAILED_LOGIN_PATTERN, event)).toBe(false);
  });

  it('does not count an error record or a record outside `message`', () => {
    expect(
      matchesFilter(FAILED_LOGIN_PATTERN, { message: { type: 'error', loginFailure: 'password' } }),
    ).toBe(false);
    expect(matchesFilter(FAILED_LOGIN_PATTERN, { type: 'request', loginFailure: 'password' })).toBe(
      false,
    );
  });
});
