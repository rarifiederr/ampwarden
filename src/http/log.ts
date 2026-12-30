/**
 * Structured request logs. One JSON object per line, which CloudWatch Logs Insights indexes.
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
}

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
