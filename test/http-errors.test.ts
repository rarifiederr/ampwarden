import { describe, expect, it } from 'vitest';
import { ApiError, apiErrorBody, HttpError, IdentityError, identityErrorBody } from '../src/http';

describe('apiErrorBody', () => {
  it('builds the Bitwarden error model, repeating the message as a validation error', () => {
    expect(apiErrorBody('Invalid password.')).toEqual({
      message: 'Invalid password.',
      validationErrors: { '': ['Invalid password.'] },
      exceptionMessage: null,
      exceptionStackTrace: null,
      innerExceptionMessage: null,
      errorModel: { message: 'Invalid password.', object: 'error' },
      object: 'error',
    });
  });

  it('takes explicit validation errors, or null', () => {
    expect(apiErrorBody('Bad input.', { email: ['Required.'] }).validationErrors).toEqual({
      email: ['Required.'],
    });
    expect(apiErrorBody('Resource not found.', null).validationErrors).toBeNull();
  });
});

describe('identityErrorBody', () => {
  it('builds the OAuth-style error with a PascalCase ErrorModel', () => {
    expect(
      identityErrorBody(
        'invalid_grant',
        'invalid_username_or_password',
        'Username or password is incorrect. Try again.',
      ),
    ).toEqual({
      error: 'invalid_grant',
      error_description: 'invalid_username_or_password',
      ErrorModel: { Message: 'Username or password is incorrect. Try again.', Object: 'error' },
    });
  });

  it('uses the description as the message by default', () => {
    expect(identityErrorBody('invalid_request', 'Missing grant.').ErrorModel.Message).toBe(
      'Missing grant.',
    );
  });
});

describe('error classes', () => {
  it('ApiError defaults to 400 and carries the API body', () => {
    const error = new ApiError('Nope.');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(400);
    expect(error.message).toBe('Nope.');
    expect(error.body).toEqual(apiErrorBody('Nope.'));
  });

  it('ApiError takes a status and validation errors', () => {
    const error = new ApiError('Gone.', { status: 404, validationErrors: null });
    expect(error.status).toBe(404);
    expect(error.body).toEqual(apiErrorBody('Gone.', null));
  });

  it('IdentityError defaults to 400', () => {
    expect(new IdentityError('invalid_request', 'Missing grant.').status).toBe(400);
  });

  it('IdentityError takes a status and carries the identity body', () => {
    const error = new IdentityError('invalid_grant', 'Bad refresh token.', { status: 401 });
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(401);
    expect(error.message).toBe('Bad refresh token.');
    expect(error.body).toEqual(identityErrorBody('invalid_grant', 'Bad refresh token.'));
  });
});
