/**
 * Links into the web vault. The vault uses hash routing, so the query string goes after the
 * route inside the fragment. Routes and parameter names follow Vaultwarden's `src/mail.rs` and
 * its `src/static/templates/email/*.hbs`, which match what the Bitwarden web vault reads.
 */

export class MailConfigError extends Error {
  override name = 'MailConfigError';
}

/**
 * Reduces a configured vault URL to its origin (`https://vault.example.com`). Only `https`
 * is accepted, apart from `http://localhost` for local testing.
 */
export function normalizeVaultUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MailConfigError('VAULT_ORIGIN is not a URL.');
  }
  const local =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new MailConfigError('VAULT_ORIGIN must use https.');
  }
  return url.origin;
}

/** `https://vault.example.com/#/<route>?a=1&b=2`, with form-encoded parameters. */
export function vaultLink(
  vaultUrl: string | undefined,
  route: string,
  params: Record<string, string> = {},
): string {
  if (vaultUrl === undefined) {
    throw new MailConfigError('VAULT_ORIGIN is not set, so emails with links cannot be sent.');
  }
  const query = new URLSearchParams(params).toString();
  return `${vaultUrl}/#/${route}${query === '' ? '' : `?${query}`}`;
}
