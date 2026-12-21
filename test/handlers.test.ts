import { describe, expect, it } from 'vitest';
import { handler as apiHandler } from '../amplify/functions/api/handler';
import { handler as identityHandler } from '../amplify/functions/identity/handler';
import { DEFAULT_HEADERS } from '../src/http';
import { makeEvent } from './fixtures';

describe.each([
  ['identity', identityHandler, '/identity/unknown'],
  ['api', apiHandler, '/api/unknown'],
])('%s placeholder handler', (_name, handler, path) => {
  it('answers 404 with no body until routes exist', async () => {
    await expect(handler(makeEvent('GET', path))).resolves.toEqual({
      statusCode: 404,
      headers: { ...DEFAULT_HEADERS },
    });
  });
});
