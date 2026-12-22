import type { ContentfulStatusCode } from 'hono/utils/http-status';

/**
 * Error body for `/api/*` and most of `/identity/*`, as Bitwarden clients parse it.
 *
 * The clients' `ErrorResponse` reads `message` and `validationErrors` case-insensitively from
 * the top level. The shape follows the Bitwarden server's `ErrorResponseModel` (camelCase) plus
 * the `errorModel` copy that Vaultwarden (`src/error.rs`) also sends, which older clients read.
 */
export interface ApiErrorBody {
  message: string;
  validationErrors: Record<string, string[]> | null;
  exceptionMessage: null;
  exceptionStackTrace: null;
  innerExceptionMessage: null;
  errorModel: { message: string; object: 'error' };
  object: 'error';
}

/**
 * Error body for `POST /identity/connect/token`, in the OAuth style the clients expect there:
 * `error` and `error_description`, with the message for the user in `ErrorModel.Message`.
 * Clients read `ErrorModel` only on identity responses.
 */
export interface IdentityErrorBody {
  error: string;
  error_description: string;
  ErrorModel: { Message: string; Object: 'error' };
}

/** Builds an `ApiErrorBody`. Without explicit validation errors the message is repeated there. */
export function apiErrorBody(
  message: string,
  validationErrors: Record<string, string[]> | null = { '': [message] },
): ApiErrorBody {
  return {
    message,
    validationErrors,
    exceptionMessage: null,
    exceptionStackTrace: null,
    innerExceptionMessage: null,
    errorModel: { message, object: 'error' },
    object: 'error',
  };
}

/** Builds an `IdentityErrorBody`. */
export function identityErrorBody(
  error: string,
  description: string,
  message: string = description,
): IdentityErrorBody {
  return {
    error,
    error_description: description,
    ErrorModel: { Message: message, Object: 'error' },
  };
}

/**
 * An error a handler throws to answer with a Bitwarden-shaped error response. The router's error
 * handler turns it into JSON with `status`. Its `message` is shown to users, so it must not
 * contain secrets or request data.
 */
export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: ApiErrorBody | IdentityErrorBody,
  ) {
    super('message' in body ? body.message : body.error_description);
    this.name = 'HttpError';
  }
}

/** A `/api`-style error, 400 unless another status is given. */
export class ApiError extends HttpError {
  constructor(
    message: string,
    options: {
      status?: ContentfulStatusCode;
      validationErrors?: Record<string, string[]> | null;
    } = {},
  ) {
    super(options.status ?? 400, apiErrorBody(message, options.validationErrors));
    this.name = 'ApiError';
  }
}

/** An OAuth-style error from `/identity/connect/token`, 400 unless another status is given. */
export class IdentityError extends HttpError {
  constructor(
    error: string,
    description: string,
    options: { message?: string; status?: ContentfulStatusCode } = {},
  ) {
    super(options.status ?? 400, identityErrorBody(error, description, options.message));
    this.name = 'IdentityError';
  }
}

/** Message for unknown routes and missing resources (the Bitwarden server's wording). */
export const NOT_FOUND_MESSAGE = 'Resource not found.';

/** Message for unexpected failures. Details go to the logs, never to the client. */
export const INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred.';
