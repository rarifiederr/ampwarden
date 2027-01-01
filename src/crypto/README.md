# Crypto helpers

Server-side crypto. The server never sees vault plaintext; this is only about tokens and
password verifiers.

- `jwt.ts`: RS256 JWTs signed by the asymmetric KMS key (`RSA_2048`,
  `RSASSA_PKCS1_V1_5_SHA_256`). `kms:Sign` receives only a SHA-256 digest; verification uses
  the public key from `kms:GetPublicKey`, cached per Lambda container. Only `RS256` headers are
  accepted.
- `access-token.ts`: the access token claims (Vaultwarden's `LoginJwtClaims`), issuing,
  verification (`nbf`, `exp` with 30 s leeway, `iss`, `api` scope) and `authenticate`, which also
  checks the user's security stamp.
- `refresh-token.ts`: random refresh tokens and the SHA-256 hash the table stores.

`src/http/auth.ts` turns a failed check into the 401 clients expect. Password re-hashing comes
with login (#14).
