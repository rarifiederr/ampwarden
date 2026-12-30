/**
 * Structured request logs. The Lambdas use Lambda's JSON log format, which writes each record as
 * one JSON line with the record under `message`; CloudWatch Logs Insights and the metric filters
 * in `amplify/custom/monitoring.ts` read its fields.
 *
 * Every field is a string, number or null, never an object: the runtime's JSON serializer expands
 * an `Error` value into its message and stack, which can quote request data.
 *
 * Only metadata is logged. Never add request or response bodies, query strings, headers other
 * than the client identification ones, or error messages that may quote a body: they can contain
 * key material, encrypted vault data and one-time tokens.
 */
export interface RequestLog {
  type: 'request';
  requestId: string;
  method: string;
  /** Raw path without the query string, or `null` where the path itself is private. */
  path: string | null;
  status: number;
  latencyMs: number;
  deviceType: string | null;
  clientName: string | null;
  clientVersion: string | null;
  /** Why the token endpoint rejected a login, when it did. Absent on every other request. */
  loginFailure?: LoginFailure;
}

/**
 * Reasons the token endpoint rejects a login, which the failed-login alarm counts. A handler
 * sets one with `c.set('loginFailure', …)`. A two-step or new-device challenge is a normal step
 * of a login, answered with a 400 like these, and must not set one.
 */
export const LOGIN_FAILURES = [
  /** Wrong master password hash, or an unknown or disabled account. */
  'password',
  /** Wrong or expired two-step code. */
  'second_factor',
  /** Unknown, expired or revoked refresh token. */
  'refresh',
  /** Wrong API key (`client_credentials`). */
  'client_credentials',
  /** Login with device: unknown, denied or expired request. */
  'auth_request',
  /** Refused by the attempt counters, before checking the credentials. */
  'throttled',
] as const;

export type LoginFailure = (typeof LOGIN_FAILURES)[number];

export interface ErrorLog {
  type: 'error';
  requestId: string;
  /** The error's class name. The message is left out because it can quote request data. */
  errorName: string;
  /** Stack frames without the first line, which repeats the message. */
  stack: string | null;
}

export type LogRecord = RequestLog | ErrorLog;

export type LogWriter = (record: LogRecord) => void;

/**
 * Writes one record through the Lambda runtime's logger. The record is passed as an object, not a
 * string: with the JSON log format the runtime then nests it under `message` as JSON, which the
 * metric filters in `amplify/custom/monitoring.ts` match on (`$.message.status`). A stringified
 * record would arrive as one opaque string.
 */
export const writeLog: LogWriter = (record) => {
  // oxlint-disable-next-line no-console -- the one place the routers write logs.
  console.info(record);
};

/** Builds an `ErrorLog` that keeps the error's type and stack frames but not its message. */
export function errorLog(requestId: string, error: unknown): ErrorLog {
  const errorName = error instanceof Error ? error.constructor.name || error.name : typeof error;
  return { type: 'error', requestId, errorName, stack: stackFrames(error) };
}

/**
 * The stack frames of an error without its first line (`Name: message`), which can quote
 * request data. The header is removed by its exact length, so a message with line breaks can't
 * slip lines into the frames; a stack that doesn't start with the header is dropped.
 */
function stackFrames(error: unknown): string | null {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return null;
  const header = error.message ? `${error.name}: ${error.message}` : error.name;
  if (!error.stack.startsWith(header)) return null;
  const frames = error.stack
    .slice(header.length)
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .join('\n');
  return frames || null;
}

/** Header values are client-controlled, so they're trimmed and capped before logging. */
export function headerForLog(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  return value.slice(0, 64);
}
