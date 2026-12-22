/** Errors repositories throw for expected outcomes; anything else is an AWS or code fault. */

/** The email already belongs to another account. */
export class EmailTakenError extends Error {
  constructor() {
    super('email is already registered');
    this.name = 'EmailTakenError';
  }
}

/** The record is missing, or it changed since the caller read it (optimistic concurrency). */
export class ConflictError extends Error {
  constructor(what: string) {
    super(`${what} is missing or was changed concurrently`);
    this.name = 'ConflictError';
  }
}

/** The refresh token is unknown, expired, already used, or belongs to another device. */
export class InvalidRefreshTokenError extends Error {
  constructor() {
    super('refresh token is invalid');
    this.name = 'InvalidRefreshTokenError';
  }
}
