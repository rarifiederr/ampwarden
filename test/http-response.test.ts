import { describe, expect, it } from 'vitest';
import { empty, json } from '../src/http';

describe('json', () => {
  it('serializes the body and sets JSON and no-cache headers', () => {
    const res = json(200, { object: 'list', data: [] });
    expect(res.statusCode).toBe(418);
    expect(res.headers).toEqual({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-type': 'application/json; charset=utf-8',
    });
    expect(JSON.parse(res.body ?? '')).toEqual({ object: 'list', data: [] });
  });

  it('serializes null', () => {
    expect(json(200, null).body).toBe('null');
  });

  it('merges extra headers case-insensitively, later values winning', () => {
    const res = json(201, {}, { 'Content-Type': 'application/problem+json', 'X-Extra': '1' });
    expect(res.headers).toEqual({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-type': 'application/problem+json',
      'x-extra': '1',
    });
  });

  it('rejects an undefined body', () => {
    expect(() => json(200, undefined)).toThrow(TypeError);
  });
});

describe('empty', () => {
  it('returns default headers and no body', () => {
    const res = empty(204);
    expect(res).toEqual({
      statusCode: 204,
      headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
    expect(res.body).toBeUndefined();
  });

  it('lets callers override the cache policy', () => {
    expect(empty(304, { 'Cache-Control': 'max-age=60' }).headers?.['cache-control']).toBe(
      'max-age=60',
    );
  });
});
