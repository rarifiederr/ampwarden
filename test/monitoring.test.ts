import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { HttpApi } from 'aws-cdk-lib/aws-apigatewayv2';
import { AttributeType, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  defineMonitoring,
  FAILED_LOGIN_PATTERN,
  monitoringSettingsFromEnv,
  THRESHOLDS,
  type MonitoringSettings,
} from '../amplify/custom/monitoring';
import { createRouter, type LogRecord } from '../src/http';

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
      email: options.email ?? false,
      ...(topicKey ? { topicKey } : {}),
    },
    settings,
  );
  return { stack, monitoring, template: Template.fromStack(stack) };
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

  it.each(['ops', 'ops@example', 'two words@example.test', 'a@b@example.test'])(
    'refuses the alert address %j',
    (value) => {
      expect(() => monitoringSettingsFromEnv({ AMPWARDEN_ALERT_EMAIL: value })).toThrow(
        'AMPWARDEN_ALERT_EMAIL',
      );
    },
  );

  it.each(['0', '-5', 'ten', '1e3', '12.345', 'Infinity', '0.00'])(
    'refuses the budget %j',
    (value) => {
      expect(() => monitoringSettingsFromEnv({ AMPWARDEN_MONTHLY_BUDGET_USD: value })).toThrow(
        'AMPWARDEN_MONTHLY_BUDGET_USD',
      );
    },
  );
});

describe('defineMonitoring', () => {
  it('creates the alarms, each notifying the topic on alarm and on recovery', () => {
    const { template, monitoring } = build({ alertEmail: 'ops@example.test' });
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    expect(Object.keys(alarms)).toHaveLength(5);
    expect(monitoring.alarms).toHaveLength(5);
    const topicRef = { Ref: Match.stringLikeRegexp('^AlertTopic') };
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

  it('alarms on Lambda errors and throttles summed over every router', () => {
    const { template } = build({});
    for (const metricName of ['Errors', 'Throttles']) {
      const alarm = Object.values(template.findResources('AWS::CloudWatch::Alarm')).find((a) =>
        JSON.stringify(a).includes(`"MetricName":"${metricName}"`),
      );
      const metrics = (alarm?.Properties?.Metrics ?? []) as {
        Expression?: string;
        MetricStat?: { Metric: { MetricName: string; Dimensions: unknown[] } };
      }[];
      const stats = metrics.filter((m) => m.MetricStat);
      expect(stats).toHaveLength(3);
      for (const m of stats) {
        expect(m.MetricStat?.Metric.MetricName).toBe(metricName);
      }
      expect(metrics.find((m) => m.Expression)?.Expression?.split(' + ')).toHaveLength(3);
    }
  });

  it('alarms on read and write throttles of the table', () => {
    const { template } = build({});
    const alarm = Object.values(template.findResources('AWS::CloudWatch::Alarm')).find((a) =>
      JSON.stringify(a).includes('ReadThrottleEvents'),
    );
    const text = JSON.stringify(alarm);
    expect(text).toContain('WriteThrottleEvents');
    expect(text).toContain('"Expression":"r + w"');
    expect(text).toContain('"Name":"TableName"');
  });

  it('counts rejected logins from the identity log group in a per-deployment namespace', () => {
    const { template, stack } = build({});
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: FAILED_LOGIN_PATTERN,
      LogGroupName: Match.anyValue(),
      MetricTransformations: [
        {
          MetricName: 'FailedLogins',
          MetricNamespace: `Ampwarden/${stack.stackName}`,
          MetricValue: '1',
        },
      ],
    });
    const filter = Object.values(template.findResources('AWS::Logs::MetricFilter'))[0];
    expect(JSON.stringify(filter)).toContain('identity');
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'FailedLogins',
      Namespace: `Ampwarden/${stack.stackName}`,
      Threshold: THRESHOLDS.failedLogins,
    });
  });

  it('adds the SES reputation alarms only when this deployment sends mail', () => {
    expect(JSON.stringify(build({}).template.toJSON())).not.toContain('AWS/SES');
    const { template } = build({}, { email: true });
    expect(Object.keys(template.findResources('AWS::CloudWatch::Alarm'))).toHaveLength(7);
    for (const [metricName, threshold] of [
      ['Reputation.BounceRate', THRESHOLDS.sesBounceRate],
      ['Reputation.ComplaintRate', THRESHOLDS.sesComplaintRate],
    ] as const) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/SES',
        MetricName: metricName,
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
    template.resourceCountIs('AWS::CloudWatch::Alarm', 5);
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
    template.resourceCountIs('AWS::SNS::TopicPolicy', 0);
  });

  it('creates a monthly cost budget notifying the topic on actual and forecast spend', () => {
    const { template } = build({ monthlyBudgetUsd: 15 });
    const topicRef = { Ref: Match.stringLikeRegexp('^AlertTopic') };
    const notification = (type: string) => ({
      Notification: {
        NotificationType: type,
        ComparisonOperator: 'GREATER_THAN',
        Threshold: 100,
        ThresholdType: 'PERCENTAGE',
      },
      Subscribers: [{ SubscriptionType: 'SNS', Address: topicRef }],
    });
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 15, Unit: 'USD' } },
      NotificationsWithSubscribers: [notification('ACTUAL'), notification('FORECASTED')],
    });
  });

  it('lets only Budgets, for this account, publish to the topic', () => {
    const { template } = build({ monthlyBudgetUsd: 15 });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: [
          {
            Sid: 'AllowBudgets',
            Effect: 'Allow',
            Principal: { Service: 'budgets.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111111111111' },
              ArnLike: {
                'aws:SourceArn': {
                  'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':budgets::111111111111:*']],
                },
              },
            },
          },
        ],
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
    for (const service of ['cloudwatch.amazonaws.com', 'budgets.amazonaws.com']) {
      expect(statements).toContainEqual(
        expect.objectContaining({
          Effect: 'Allow',
          Principal: { Service: service },
          Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
          Condition: { StringEquals: { 'aws:SourceAccount': '111111111111' } },
        }),
      );
    }
  });
});

describe('the failed-login metric filter', () => {
  it("matches the fields of the router's log record for a rejected token request", async () => {
    const records: LogRecord[] = [];
    const app = createRouter({ basePath: '/identity', log: (r) => records.push(r) });
    app.post('/connect/token', (c) => c.json({ error: 'invalid_grant' }, 400));
    await app.request('/identity/connect/token', { method: 'POST' });
    expect(records).toEqual([
      expect.objectContaining({ type: 'request', path: '/identity/connect/token', status: 400 }),
    ]);
    // The pattern reads the record under `message`, where the JSON log format nests it.
    expect(FAILED_LOGIN_PATTERN).toBe(
      '{ $.message.type = "request" && $.message.path = "/identity/connect/token" && $.message.status = 400 }',
    );
  });
});
