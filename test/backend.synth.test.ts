import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Resource = { Type: string; Properties?: Record<string, unknown> };

const friendlyName = (fn: Resource) =>
  (fn.Properties?.Tags as { Key: string; Value: string }[] | undefined)?.find(
    (tag) => tag.Key === 'amplify:friendly-name',
  )?.Value;

const outdirs: string[] = [];
let resources: Resource[] = [];
let mailResources: Resource[] = [];

/** Synthesizes the backend with the given extra environment and returns every resource. */
function synth(env: Record<string, string | undefined>): Resource[] {
  const outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
  outdirs.push(outdir);
  const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
  }
  return readdirSync(outdir)
    .filter((file) => file.endsWith('.template.json'))
    .flatMap((file) => {
      const template = JSON.parse(readFileSync(join(outdir, file), 'utf8')) as {
        Resources?: Record<string, Resource>;
      };
      return Object.values(template.Resources ?? {});
    });
}

beforeAll(() => {
  const noMail = { AMPWARDEN_MAIL_FROM: undefined, AMPWARDEN_MAIL_CONFIGURATION_SET: undefined };
  resources = synth(noMail);
  mailResources = synth({
    AMPWARDEN_MAIL_FROM: 'Ampwarden <no-reply@Mail.Example.test>',
    AMPWARDEN_MAIL_CONFIGURATION_SET: 'ampwarden-events',
  });
}, 300_000);

afterAll(() => {
  for (const outdir of outdirs) {
    rmSync(outdir, { recursive: true, force: true });
  }
});

type Statement = { Action?: unknown; Resource?: unknown; Condition?: unknown };

const sesStatements = (all: Resource[]) =>
  all
    .filter((r) => r.Type === 'AWS::IAM::Policy')
    .flatMap(
      (policy) =>
        (policy.Properties?.PolicyDocument as { Statement?: Statement[] } | undefined)?.Statement ??
        [],
    )
    .filter((statement) => JSON.stringify(statement.Action).includes('ses:'));

const routerEnv = (all: Resource[], name: string) =>
  (
    all.find((r) => r.Type === 'AWS::Lambda::Function' && friendlyName(r) === name)?.Properties
      ?.Environment as { Variables?: Record<string, unknown> } | undefined
  )?.Variables ?? {};

describe('synthesized backend', () => {
  it('defines the identity and api router Lambdas on Node 26 within the HTTP API timeout', () => {
    const functions = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
    const routers = functions.filter((fn) => ['identity', 'api'].includes(friendlyName(fn) ?? ''));
    expect(routers.map(friendlyName).toSorted()).toEqual(['api', 'identity']);
    expect(routers).toHaveLength(2);
    for (const fn of routers) {
      expect(fn.Properties?.Runtime).toBe('nodejs26.x');
      expect(fn.Properties?.Timeout).toBeLessThan(30);
    }
  });

  it('gives every Lambda log group a finite retention', () => {
    const logGroups = resources.filter((r) => r.Type === 'AWS::Logs::LogGroup');
    expect(logGroups.length).toBeGreaterThanOrEqual(2);
    for (const group of logGroups) {
      expect(group.Properties?.RetentionInDays).toBeTypeOf('number');
    }
  });

  it('grants no SES access and sets no sender when AMPWARDEN_MAIL_FROM is unset', () => {
    expect(sesStatements(resources)).toEqual([]);
    for (const name of ['identity', 'api']) {
      expect(routerEnv(resources, name)).not.toHaveProperty('MAIL_FROM');
    }
  });

  it('lets both routers send from the configured address only', () => {
    for (const name of ['identity', 'api']) {
      expect(routerEnv(mailResources, name)).toMatchObject({
        MAIL_FROM: 'Ampwarden <no-reply@Mail.Example.test>',
        MAIL_CONFIGURATION_SET: 'ampwarden-events',
      });
    }
    const statements = sesStatements(mailResources);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.Action).toBe('ses:SendEmail');
      expect(statement.Condition).toEqual({
        StringEquals: { 'ses:FromAddress': 'no-reply@mail.example.test' },
      });
      const arns = JSON.stringify(statement.Resource);
      expect(arns).toContain(':identity/mail.example.test"');
      expect(arns).toContain(':identity/no-reply@mail.example.test');
      expect(arns).toContain(':configuration-set/ampwarden-events');
      expect(arns).not.toContain('*');
    }
  });

  it('fails the synth on a malformed sender, rather than deploying a broken mailer', () => {
    const outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
    outdirs.push(outdir);
    const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], {
      encoding: 'utf8',
      env: { ...process.env, AMPWARDEN_MAIL_FROM: 'not-an-address' },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('InvalidEmailAddressError');
  }, 120_000);
});
