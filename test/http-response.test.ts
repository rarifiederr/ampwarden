import { describe, expect, it } from 'vitest';
import { empty, json } from '../src/http/index';

describe('json', () => {
  it('serializes the body and sets a JSON content type', () => {
    const res = json(200, { object: 'list', data: [] });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toEqual({ 'content-type': 'application/json; charset=utf-8' });
    expect(JSON.parse(res.body ?? '')).toEqual({ object: 'list', data: [] });
  });

  it('merges extra headers', () => {
    const res = json(201, null, { 'cache-control': 'no-store' });
    expect(res.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    expect(res.body).toBe('null');
  });
});

describe('empty', () => {
  it('returns no body', () => {
    const res = empty(204);
    expect(res).toEqual({ statusCode: 204, headers: {} });
  });
});
