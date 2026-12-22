import { describe, expect, it } from 'vitest';
import { errorLog, headerForLog } from '../src/http';

describe('errorLog', () => {
  it('keeps the class name and frames but not the message', () => {
    const record = errorLog('r1', new RangeError('secret-message'));
    expect(record).toMatchObject({ type: 'error', requestId: 'r1', errorName: 'RangeError' });
    expect(record.stack).toMatch(/^\s+at /);
    expect(JSON.stringify(record)).not.toContain('secret-message');
  });

  it('does not let a multi-line message pose as stack frames', () => {
    const record = errorLog('r1', new Error('first\n    at secret-frame (leak.js:1:1)'));
    expect(JSON.stringify(record)).not.toContain('secret-frame');
    expect(record.stack).toMatch(/^\s+at /);
  });

  it('drops a stack that does not start with the error header', () => {
    const error = new Error('secret');
    error.stack = 'custom secret stack\n    at x (y.js:1:1)';
    expect(errorLog('r1', error).stack).toBeNull();
  });

  it('describes non-Error values by type only', () => {
    expect(errorLog('r1', 'secret-string')).toEqual({
      type: 'error',
      requestId: 'r1',
      errorName: 'string',
      stack: null,
    });
  });
});

describe('headerForLog', () => {
  it('maps missing and empty values to null and caps long ones', () => {
    expect(headerForLog(undefined)).toBeNull();
    expect(headerForLog('')).toBeNull();
    expect(headerForLog('web')).toBe('web');
    expect(headerForLog('x'.repeat(100))).toHaveLength(64);
  });
});
