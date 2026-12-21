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

let outdir: string;
let resources: Resource[] = [];

beforeAll(() => {
  outdir = mkdtempSync(join(tmpdir(), 'ampwarden-synth-'));
  const result = spawnSync(process.execPath, ['scripts/synth.mjs', outdir], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`synth failed:\n${result.stdout}\n${result.stderr}`);
  }
  resources = readdirSync(outdir)
    .filter((file) => file.endsWith('.template.json'))
    .flatMap((file) => {
      const template = JSON.parse(readFileSync(join(outdir, file), 'utf8')) as {
        Resources?: Record<string, Resource>;
      };
      return Object.values(template.Resources ?? {});
    });
}, 180_000);

afterAll(() => {
  rmSync(outdir, { recursive: true, force: true });
});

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
});
