import { Annotations, Duration, type Stack } from 'aws-cdk-lib';
import type { HttpApi } from 'aws-cdk-lib/aws-apigatewayv2';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import {
  Alarm,
  ComparisonOperator,
  Dashboard,
  GraphWidget,
  MathExpression,
  Metric,
  TextWidget,
  TreatMissingData,
  type IMetric,
} from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { Function as LambdaFunction, type IFunction } from 'aws-cdk-lib/aws-lambda';
import { FilterPattern, MetricFilter } from 'aws-cdk-lib/aws-logs';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';

/**
 * Monitoring settings, read when the backend is synthesized from the deploy's environment
 * (Amplify Hosting environment variables per branch, or the shell for a sandbox), so no address
 * is committed. See docs/monitoring.md.
 */
export interface MonitoringSettings {
  /** `AMPWARDEN_ALERT_EMAIL`: where alarm and budget notifications go. Unset: nowhere. */
  alertEmail?: string;
  /** `AMPWARDEN_MONTHLY_BUDGET_USD`: monthly AWS spend that triggers a budget alert. */
  monthlyBudgetUsd?: number;
}

// Deliberately loose: one @, no spaces, a dot in the domain. SNS sends a confirmation mail, so a
// typo shows up as a subscription that never confirms rather than as a silent failure.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function monitoringSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MonitoringSettings {
  const alertEmail = env.AMPWARDEN_ALERT_EMAIL?.trim();
  const budget = env.AMPWARDEN_MONTHLY_BUDGET_USD?.trim();
  if (alertEmail && (!EMAIL.test(alertEmail) || alertEmail.length > 254)) {
    throw new Error('AMPWARDEN_ALERT_EMAIL is not an email address.');
  }
  let monthlyBudgetUsd: number | undefined;
  if (budget) {
    monthlyBudgetUsd = /^\d{1,7}(\.\d{1,2})?$/.test(budget) ? Number(budget) : Number.NaN;
    if (!(monthlyBudgetUsd > 0)) {
      throw new Error('AMPWARDEN_MONTHLY_BUDGET_USD must be a positive amount in US dollars.');
    }
  }
  return {
    ...(alertEmail ? { alertEmail } : {}),
    ...(monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd } : {}),
  };
}

export interface MonitoredResources {
  /** The router Lambdas, by name. `identity` also feeds the failed-login metric. */
  functions: { identity: IFunction } & Record<string, IFunction>;
  httpApi: HttpApi;
  table: ITable;
  /** Whether SES sending is configured, which adds the bounce and complaint rate alarms. */
  email: boolean;
  /**
   * A customer managed key for the alert topic. CloudWatch and Budgets can't publish to a topic
   * encrypted with the AWS managed `aws/sns` key, so without one the topic uses SNS's default
   * (no SSE). Alerts carry alarm names and metric values, never vault data.
   */
  topicKey?: IKey;
}

/** Alarm thresholds. Kept here, with their reasons, so docs/monitoring.md can point at them. */
export const THRESHOLDS = {
  /** 5xx responses from the HTTP API in 5 minutes. A count, not a percentage: a household
   *  deployment sees too few requests for a percentage to mean anything. */
  serverErrors: 5,
  /** Lambda errors (crashes, timeouts, out of memory) across the routers in 5 minutes. The
   *  routers turn handler exceptions into 500s, so any Lambda error is unexpected. */
  lambdaErrors: 1,
  lambdaThrottles: 1,
  /** DynamoDB read and write throttle events in 5 minutes. On-demand tables rarely throttle. */
  dynamoThrottles: 1,
  /** Rejected password and refresh grants (400 from /identity/connect/token) in 5 minutes. */
  failedLogins: 20,
  /** SES reviews an account at a 5% bounce rate and 0.1% complaint rate; alert at those. */
  sesBounceRate: 0.05,
  sesComplaintRate: 0.001,
} as const;

/** CloudWatch Logs filter for the router's request record of a rejected login. */
export const FAILED_LOGIN_PATTERN =
  '{ $.message.type = "request" && $.message.path = "/identity/connect/token" && $.message.status = 400 }';

/**
 * The log group a function writes to. Amplify types its Lambdas as `IFunction`, but creates
 * them as `Function`s, which know their log group.
 */
function logGroupOf(fn: IFunction) {
  if (!(fn instanceof LambdaFunction)) {
    throw new TypeError(`Can't find the log group of ${fn.node.path}.`);
  }
  return fn.logGroup;
}

/** An account-wide SES reputation metric, a fraction from 0 to 1. */
const sesMetric = (metricName: string) =>
  new Metric({ namespace: 'AWS/SES', metricName, period: Duration.hours(1), statistic: 'Maximum' });

export interface Monitoring {
  topic: Topic;
  alarms: Alarm[];
  dashboard: Dashboard;
  budget?: CfnBudget;
}

/**
 * Alarms, a dashboard and an optional budget for one deployment (#53), all notifying one SNS
 * topic. With `AMPWARDEN_ALERT_EMAIL` unset the alarms still exist and show in the console, but
 * nothing is subscribed; the synth warns about that.
 */
export function defineMonitoring(
  stack: Stack,
  resources: MonitoredResources,
  settings: MonitoringSettings,
): Monitoring {
  const topic = new Topic(stack, 'AlertTopic', {
    displayName: 'Ampwarden alerts',
    ...(resources.topicKey ? { masterKey: resources.topicKey } : {}),
  });
  if (settings.alertEmail) {
    topic.addSubscription(new EmailSubscription(settings.alertEmail));
  } else {
    Annotations.of(stack).addWarningV2(
      'ampwarden:monitoring:no-alert-email',
      'AMPWARDEN_ALERT_EMAIL is not set: alarms and budget alerts will notify no one.',
    );
  }
  const notify = new SnsAction(topic);

  const fiveMinutes = Duration.minutes(5);
  const alarms: Alarm[] = [];
  const alarm = (id: string, description: string, metric: IMetric, threshold: number) => {
    const a = new Alarm(stack, id, {
      metric,
      alarmDescription: description,
      threshold,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      // No traffic means nothing is failing; a missing metric must not page anyone.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    a.addAlarmAction(notify);
    a.addOkAction(notify);
    alarms.push(a);
    return a;
  };

  const serverErrors = resources.httpApi.metricServerError({
    period: fiveMinutes,
    statistic: 'Sum',
  });
  alarm(
    'ServerErrorsAlarm',
    `The HTTP API answered ${THRESHOLDS.serverErrors} or more 5xx responses in 5 minutes.`,
    serverErrors,
    THRESHOLDS.serverErrors,
  );

  const functions = Object.entries(resources.functions);
  // Ids are unique per graph, so each sum names its metrics with its own prefix.
  const sumOver = (label: string, prefix: string, metricOf: (fn: IFunction) => Metric) =>
    new MathExpression({
      label,
      expression: functions.map((_, i) => `${prefix}${i}`).join(' + '),
      usingMetrics: Object.fromEntries(
        functions.map(([, fn], i) => [`${prefix}${i}`, metricOf(fn)]),
      ),
      period: fiveMinutes,
    });
  const lambdaErrors = sumOver('Lambda errors', 'errors', (fn) =>
    fn.metricErrors({ period: fiveMinutes, statistic: 'Sum' }),
  );
  const lambdaThrottles = sumOver('Lambda throttles', 'throttles', (fn) =>
    fn.metricThrottles({ period: fiveMinutes, statistic: 'Sum' }),
  );
  alarm(
    'LambdaErrorsAlarm',
    'A router Lambda crashed, timed out or ran out of memory.',
    lambdaErrors,
    THRESHOLDS.lambdaErrors,
  );
  alarm(
    'LambdaThrottlesAlarm',
    'A router Lambda was throttled (account or function concurrency limit).',
    lambdaThrottles,
    THRESHOLDS.lambdaThrottles,
  );

  const tableMetric = (metricName: string) =>
    new Metric({
      namespace: 'AWS/DynamoDB',
      metricName,
      dimensionsMap: { TableName: resources.table.tableName },
      period: fiveMinutes,
      statistic: 'Sum',
    });
  const dynamoThrottles = new MathExpression({
    label: 'DynamoDB throttle events',
    expression: 'r + w',
    usingMetrics: { r: tableMetric('ReadThrottleEvents'), w: tableMetric('WriteThrottleEvents') },
    period: fiveMinutes,
  });
  alarm(
    'DynamoThrottlesAlarm',
    'DynamoDB throttled reads or writes on the vault table.',
    dynamoThrottles,
    THRESHOLDS.dynamoThrottles,
  );

  // A per-deployment namespace (the stack name resolves at deploy time): staging and production
  // share an account, and a metric filter can't add a dimension that isn't a log field.
  const namespace = `Ampwarden/${stack.stackName}`;
  const failedLoginFilter = new MetricFilter(stack, 'FailedLoginsFilter', {
    logGroup: logGroupOf(resources.functions.identity),
    filterPattern: FilterPattern.literal(FAILED_LOGIN_PATTERN),
    metricNamespace: namespace,
    metricName: 'FailedLogins',
    metricValue: '1',
  });
  const failedLogins = failedLoginFilter.metric({ period: fiveMinutes, statistic: 'Sum' });
  alarm(
    'FailedLoginsAlarm',
    `${THRESHOLDS.failedLogins} or more logins were rejected in 5 minutes.`,
    failedLogins,
    THRESHOLDS.failedLogins,
  );

  // Account-wide SES reputation metrics, only worth watching once this deployment sends mail.
  const sesMetrics: Metric[] = [];
  if (resources.email) {
    const bounce = sesMetric('Reputation.BounceRate');
    const complaint = sesMetric('Reputation.ComplaintRate');
    sesMetrics.push(bounce, complaint);
    alarm(
      'SesBounceRateAlarm',
      'The SES bounce rate reached the level at which SES reviews the account.',
      bounce,
      THRESHOLDS.sesBounceRate,
    );
    alarm(
      'SesComplaintRateAlarm',
      'The SES complaint rate reached the level at which SES reviews the account.',
      complaint,
      THRESHOLDS.sesComplaintRate,
    );
  }

  const dashboard = new Dashboard(stack, 'Dashboard', {
    defaultInterval: Duration.days(1),
  });
  dashboard.addWidgets(
    new TextWidget({
      markdown:
        '# Ampwarden\nRequests, errors and throttles for this deployment. Alarms: see docs/monitoring.md.',
      width: 24,
      height: 2,
    }),
  );
  dashboard.addWidgets(
    new GraphWidget({
      title: 'HTTP API requests and errors',
      left: [
        resources.httpApi.metricCount({ period: fiveMinutes, statistic: 'Sum' }),
        resources.httpApi.metricClientError({ period: fiveMinutes, statistic: 'Sum' }),
        serverErrors,
      ],
      width: 12,
    }),
    new GraphWidget({
      title: 'HTTP API latency (p50, p99)',
      left: [
        resources.httpApi.metricLatency({ period: fiveMinutes, statistic: 'p50' }),
        resources.httpApi.metricLatency({ period: fiveMinutes, statistic: 'p99' }),
      ],
      width: 12,
    }),
  );
  dashboard.addWidgets(
    new GraphWidget({
      title: 'Lambda duration (p99)',
      left: functions.map(([name, fn]) =>
        fn.metricDuration({ period: fiveMinutes, statistic: 'p99', label: name }),
      ),
      width: 12,
    }),
    new GraphWidget({
      title: 'Lambda errors and throttles',
      left: [lambdaErrors, lambdaThrottles],
      width: 12,
    }),
  );
  dashboard.addWidgets(
    new GraphWidget({
      title: 'DynamoDB consumed capacity and throttles',
      left: [tableMetric('ConsumedReadCapacityUnits'), tableMetric('ConsumedWriteCapacityUnits')],
      right: [dynamoThrottles],
      width: 12,
    }),
    new GraphWidget({
      title: 'Rejected logins',
      left: [failedLogins],
      width: 12,
    }),
  );
  if (sesMetrics.length > 0) {
    dashboard.addWidgets(
      new GraphWidget({ title: 'SES reputation (account-wide)', left: sesMetrics, width: 12 }),
    );
  }

  let budget: CfnBudget | undefined;
  if (settings.monthlyBudgetUsd !== undefined) {
    // Budgets publish to the topic as their own service principal, limited to this account.
    topic.addToResourcePolicy(
      new PolicyStatement({
        sid: 'AllowBudgets',
        effect: Effect.ALLOW,
        principals: [new ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: { 'aws:SourceArn': `arn:${stack.partition}:budgets::${stack.account}:*` },
        },
      }),
    );
    const subscribers = [{ subscriptionType: 'SNS', address: topic.topicArn }];
    const notification = (notificationType: 'ACTUAL' | 'FORECASTED') => ({
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold: 100,
        thresholdType: 'PERCENTAGE',
      },
      subscribers,
    });
    // Budgets cover the whole account's spend: set the amount on one deployment only.
    budget = new CfnBudget(stack, 'MonthlyBudget', {
      budget: {
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: settings.monthlyBudgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [notification('ACTUAL'), notification('FORECASTED')],
    });
  }

  if (resources.topicKey) {
    // CloudWatch and Budgets need the topic's key to publish to it.
    for (const service of ['cloudwatch.amazonaws.com', 'budgets.amazonaws.com']) {
      resources.topicKey.addToResourcePolicy(
        new PolicyStatement({
          sid: `AllowPublishFrom${service.split('.')[0]}`,
          effect: Effect.ALLOW,
          principals: [new ServicePrincipal(service)],
          actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
        }),
      );
    }
  }

  return { topic, alarms, dashboard, ...(budget ? { budget } : {}) };
}
