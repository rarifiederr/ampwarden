import { describe, expect, it } from 'vitest';
import { compareStep, summaryMarkdown } from '../e2e/contract/compare';
import type { StepResult } from '../e2e/contract/steps';
import type { HttpResult } from '../e2e/lib/client';
import { compareShapes, formatDifference, pathMatcher, shapeOf } from '../e2e/lib/shape';

const diff = (reference: unknown, target: unknown, ignore: string[] = []) =>
  compareShapes(shapeOf(reference), shapeOf(target), ignore).map(formatDifference);

describe('shapeOf', () => {
  it('records keys and types, not values', () => {
    expect(shapeOf({ a: 1, b: 'x', c: true, d: null })).toEqual({
      kind: 'object',
      keys: {
        a: { kind: 'number' },
        b: { kind: 'string' },
        c: { kind: 'boolean' },
        d: { kind: 'null' },
      },
    });
    expect(shapeOf({ a: 1 })).toEqual(shapeOf({ a: 2 }));
  });

  it('merges array elements: a union of object keys, with null giving way', () => {
    expect(shapeOf([{ a: 1 }, { b: 'x' }, { a: null }])).toEqual(shapeOf([{ a: 1, b: 'x' }]));
    expect(shapeOf([null, 'x'])).toEqual(shapeOf(['x']));
    expect(shapeOf([])).toEqual({ kind: 'array', items: undefined });
    expect(shapeOf([[1], []])).toEqual(shapeOf([[1]]));
  });
});

describe('compareShapes', () => {
  it('finds nothing when only values differ', () => {
    expect(diff({ id: 'a', n: 1, list: [{ x: 1 }] }, { id: 'b', n: 2, list: [{ x: 9 }] })).toEqual(
      [],
    );
  });

  it('reports missing keys, extra keys and type changes with their paths', () => {
    expect(
      diff(
        { kdf: 0, profile: { email: 'a', name: 'b' }, ciphers: [{ login: { uris: [] } }] },
        { kdf: '0', profile: { email: 'a', extra: 1 }, ciphers: [{ login: 'x' }] },
      ),
    ).toEqual([
      'kdf: string, reference has number',
      'profile.name: missing (reference has string)',
      'profile.extra: extra (number, not in the reference)',
      'ciphers[].login: string, reference has object',
    ]);
  });

  it('lets null match any type, and an empty array match any array', () => {
    expect(diff({ hint: null, list: [] }, { hint: 'x', list: [{ a: 1 }] })).toEqual([]);
    expect(diff({ hint: 'x' }, { hint: null })).toEqual([]);
    expect(diff({ list: [1] }, { list: 'x' })).toEqual([
      'list: string, reference has array<number>',
    ]);
  });

  it('compares top-level values such as JSON strings', () => {
    expect(diff('2026.1.0', '2026.2.0')).toEqual([]);
    expect(diff('x', { a: 1 })).toEqual(['$: object, reference has string']);
  });

  it('skips ignored paths and everything under them', () => {
    const reference = { featureStates: { a: true }, version: '1' };
    const target = { featureStates: { b: true, c: { d: 1 } }, version: '1' };
    expect(diff(reference, target)).toHaveLength(3);
    expect(diff(reference, target, ['featureStates.*'])).toEqual([]);
    // Ignoring the children does not hide the parent going missing.
    expect(diff(reference, { version: '1' }, ['featureStates.*'])).toEqual([
      'featureStates: missing (reference has object)',
    ]);
  });
});

describe('pathMatcher', () => {
  it('matches one key per star, literal brackets and dots, and sub-paths', () => {
    const match = pathMatcher(['featureStates.*', 'ciphers[].login']);
    expect(match('featureStates.flag')).toBe(true);
    expect(match('featureStates.flag.nested')).toBe(true);
    expect(match('featureStates')).toBe(false);
    expect(match('ciphers[].login')).toBe(true);
    expect(match('ciphers[].login.uris[]')).toBe(true);
    expect(match('ciphers[].loginx')).toBe(false);
    expect(match('ciphersX.login')).toBe(false);
  });
});

const ok = (json: unknown, status = 200, contentType = 'application/json'): StepResult => ({
  step: 's',
  result: { status, contentType, json, contentLength: undefined } satisfies HttpResult,
});

describe('compareStep', () => {
  it('passes matching responses', () => {
    expect(compareStep(ok({ a: 1 }), ok({ a: 2 }))).toEqual([]);
    expect(compareStep(ok(undefined, 204, ''), ok(undefined, 204, ''))).toEqual([]);
  });

  it('reports a status change without comparing the two error bodies', () => {
    expect(compareStep(ok({ a: 1 }), ok({ message: 'x' }, 404))).toEqual([
      'status 404, reference 200',
    ]);
  });

  it('reports a JSON body where the reference sent none, and the reverse', () => {
    expect(compareStep(ok(undefined, 200, 'text/plain'), ok('x'))).toEqual([
      'content type application/json, reference text/plain',
    ]);
    expect(compareStep(ok('x'), ok(undefined, 200, ''))).toEqual([
      'content type none, reference application/json',
    ]);
  });

  it('applies the step ignore list to shape differences', () => {
    expect(compareStep(ok({ f: { a: 1 } }), ok({ f: { b: 1 } }), ['f.*'])).toEqual([]);
  });

  it('fails a step either server skipped', () => {
    const skipped: StepResult = { step: 's', skipped: 'no folderId from an earlier step' };
    expect(compareStep(ok({}), skipped)).toEqual([
      'skipped on the target: no folderId from an earlier step',
    ]);
    expect(compareStep(skipped, ok({}))).toEqual([
      'the reference server could not run this step: no folderId from an earlier step',
    ]);
  });
});

describe('summaryMarkdown', () => {
  it('counts matching steps and escapes table cells', () => {
    const markdown = summaryMarkdown('http://ref', 'http://target', [
      { step: 'GET /a', problems: [] },
      { step: 'GET /b', problems: ['x | y', 'z'] },
    ]);
    expect(markdown).toContain('1 of 2 steps match.');
    expect(markdown).toContain('| GET /a | matches |');
    expect(markdown).toContain(String.raw`| GET /b | x \| y<br>z |`);
  });
});
