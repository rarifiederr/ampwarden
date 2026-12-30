import type { Device } from '../models/device';
import type { User } from '../models/user';
import { InvalidTokenError, JwtSigner, JwtVerifier, type SigningKeyClient } from './jwt';

/** Environment variable holding the signing key's ARN, set by `amplify/backend.ts`. */
export const TOKEN_SIGNING_KEY_ENV = 'TOKEN_SIGNING_KEY_ID';

/** Access token lifetime: one hour, as the Bitwarden server issues (`expires_in`). */
export const ACCESS_TOKEN_LIFETIME_SECONDS = 60 * 60;

/** Clock skew allowed on `nbf` and `exp`, as in Vaultwarden's `decode_jwt` (src/auth.rs). */
export const CLOCK_LEEWAY_SECONDS = 30;

/**
 * Claims of a login access token. Names and types follow Vaultwarden's `LoginJwtClaims`
 * (src/auth.rs), which match the Bitwarden server's: clients decode the token and read `sub`,
 * `email`, `email_verified`, `name`, `premium`, `amr` and the organization claims.
 */
export interface AccessTokenClaims {
  nbf: number;
  exp: number;
  iss: string;
  /** User id. */
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  /** Always true: a self-hosted server has no billing, so Premium features unlock. */
  premium: boolean;
  /** The user's security stamp when the token was issued. */
  sstamp: string;
  /** The device's client-generated identifier. */
  device: string;
  scope: string[];
  amr: string[];
  /** Organization ids by role. Empty until organizations exist (#36). */
  orgowner: string[];
  orgadmin: string[];
  orguser: string[];
  orgmanager: string[];
}

/**
 * The `iss` claim: the vault origin with `|login`, as Vaultwarden's `JWT_LOGIN_ISSUER`. Without
 * a configured origin (a sandbox before #22) it is the constant `ampwarden|login`. Changing the
 * origin invalidates every outstanding access token, which signs every client out: clients log
 * out on a 401 rather than refreshing.
 */
export function accessTokenIssuer(vaultOrigin: string | undefined): string {
  return `${vaultOrigin || 'ampwarden'}|login`;
}

export interface AccessTokensOptions {
  /** ARN or id of the KMS signing key. */
  keyId: string;
  client: SigningKeyClient;
  issuer: string;
  /** Clock, replaced in tests. */
  now?: () => Date;
}

const STRING_CLAIMS = ['iss', 'sub', 'email', 'name', 'sstamp', 'device'] as const;
const STRING_ARRAY_CLAIMS = [
  'scope',
  'amr',
  'orgowner',
  'orgadmin',
  'orguser',
  'orgmanager',
] as const;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Issues and verifies access tokens. Create one per Lambda container, so the public key is cached. */
export class AccessTokens {
  private readonly signer: JwtSigner;
  private readonly verifier: JwtVerifier;
  private readonly issuer: string;
  private readonly now: () => Date;

  constructor(options: AccessTokensOptions) {
    this.signer = new JwtSigner(options.keyId, options.client);
    this.verifier = new JwtVerifier(options.keyId, options.client);
    this.issuer = options.issuer;
    this.now = options.now ?? (() => new Date());
  }

  /** The claims `issue` signs for this user and device. */
  claims(user: User, device: Pick<Device, 'identifier'>): AccessTokenClaims {
    const now = Math.floor(this.now().getTime() / 1000);
    return {
      nbf: now,
      exp: now + ACCESS_TOKEN_LIFETIME_SECONDS,
      iss: this.issuer,
      sub: user.id,
      email: user.email,
      email_verified: user.emailVerifiedAt !== undefined,
      name: user.name ?? '',
      premium: true,
      sstamp: user.securityStamp,
      device: device.identifier,
      scope: ['api', 'offline_access'],
      amr: ['Application'],
      orgowner: [],
      orgadmin: [],
      orguser: [],
      orgmanager: [],
    };
  }

  /** Signs an access token. `expiresIn` is the token endpoint's `expires_in`. */
  async issue(
    user: User,
    device: Pick<Device, 'identifier'>,
  ): Promise<{ token: string; expiresIn: number; claims: AccessTokenClaims }> {
    const claims = this.claims(user, device);
    const token = await this.signer.sign(claims);
    return { token, expiresIn: ACCESS_TOKEN_LIFETIME_SECONDS, claims };
  }

  /**
   * Verifies the signature, the claim types, `nbf`, `exp` (30 s leeway), `iss` and the `api`
   * scope. The security stamp needs the user record; `authenticate` checks it.
   * @throws InvalidTokenError on any failure.
   */
  async verify(token: string): Promise<AccessTokenClaims> {
    const payload = await this.verifier.verify(token);
    for (const name of STRING_CLAIMS) {
      if (typeof payload[name] !== 'string') throw new InvalidTokenError(`bad ${name} claim`);
    }
    for (const name of STRING_ARRAY_CLAIMS) {
      if (!isStringArray(payload[name])) throw new InvalidTokenError(`bad ${name} claim`);
    }
    for (const name of ['nbf', 'exp'] as const) {
      if (!Number.isFinite(payload[name])) throw new InvalidTokenError(`bad ${name} claim`);
    }
    if (typeof payload.email_verified !== 'boolean' || typeof payload.premium !== 'boolean') {
      throw new InvalidTokenError('bad boolean claim');
    }
    const claims = payload as unknown as AccessTokenClaims;

    const now = this.now().getTime() / 1000;
    if (claims.exp <= now - CLOCK_LEEWAY_SECONDS) throw new InvalidTokenError('expired');
    if (claims.nbf > now + CLOCK_LEEWAY_SECONDS) throw new InvalidTokenError('not yet valid');
    if (claims.iss !== this.issuer) throw new InvalidTokenError('wrong issuer');
    if (!claims.scope.includes('api')) throw new InvalidTokenError('missing api scope');
    if (claims.sub === '' || claims.sstamp === '' || claims.device === '') {
      throw new InvalidTokenError('empty subject, stamp or device');
    }
    return claims;
  }
}

/** Reads users by id; `UserRepository` satisfies it. */
export interface UserLookup {
  getById(id: string): Promise<User | undefined>;
}

/**
 * Verifies an access token and loads its user. The token is rejected if the user is gone or
 * disabled, or if the user's security stamp has changed since it was issued, so changing the
 * stamp signs out every device on its next request. #15 adds the device check on top.
 * @throws InvalidTokenError on any failure.
 */
export async function authenticate(
  token: string,
  tokens: AccessTokens,
  users: UserLookup,
): Promise<{ claims: AccessTokenClaims; user: User }> {
  const claims = await tokens.verify(token);
  const user = await users.getById(claims.sub);
  if (!user) throw new InvalidTokenError('unknown user');
  if (!user.enabled) throw new InvalidTokenError('user disabled');
  if (user.securityStamp !== claims.sstamp) throw new InvalidTokenError('security stamp changed');
  return { claims, user };
}
