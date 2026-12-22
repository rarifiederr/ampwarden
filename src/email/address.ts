import { domainToASCII } from 'node:url';

/** RFC 5321 caps a forward path at 256 octets; Bitwarden caps emails at 256 characters. */
const MAX_ADDRESS_LENGTH = 256;

// No whitespace, no control characters and none of the characters that would need quoting in an
// address header. Stricter than RFC 5322 on purpose: quoted local parts and comments are refused.
const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export class InvalidEmailAddressError extends Error {
  override name = 'InvalidEmailAddressError';
}

/**
 * Checks an address and returns it in the form SES accepts: the domain in lowercase ASCII
 * (punycode for internationalized domains), the local part unchanged. SES can't deliver to a
 * non-ASCII local part, so those are refused rather than failing later.
 */
export function normalizeAddress(address: string): string {
  if (address.length > MAX_ADDRESS_LENGTH) {
    throw new InvalidEmailAddressError('The address is too long.');
  }
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) {
    throw new InvalidEmailAddressError('The address has no local part or domain.');
  }
  const local = address.slice(0, at);
  const domain = domainToASCII(address.slice(at + 1));
  if (
    !LOCAL_PART.test(local) ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    local.length > 64
  ) {
    throw new InvalidEmailAddressError('The local part of the address is not supported.');
  }
  if (!DOMAIN.test(domain)) {
    throw new InvalidEmailAddressError('The domain of the address is not valid.');
  }
  return `${local}@${domain}`;
}

export interface SenderAddress {
  /** Display name, if any, as configured. */
  name?: string;
  /** Bare address, normalized. */
  address: string;
  /** Lowercase ASCII domain: the SES identity that must be verified. */
  domain: string;
}

/**
 * Parses the configured sender, either `no-reply@example.com` or
 * `Display Name <no-reply@example.com>`.
 */
export function parseSender(value: string): SenderAddress {
  const trimmed = value.trim();
  const match = /^(.*?)\s*<([^<>]+)>$/.exec(trimmed);
  const rawName = match ? match[1]!.trim().replace(/^"(.*)"$/, '$1') : undefined;
  const address = normalizeAddress(match ? match[2]! : trimmed);
  if (rawName !== undefined && /[\p{Cc}<>]/u.test(rawName)) {
    throw new InvalidEmailAddressError('The sender display name has unsupported characters.');
  }
  const name = rawName === '' ? undefined : rawName;
  return { ...(name === undefined ? {} : { name }), address, domain: address.split('@')[1]! };
}

/**
 * Formats a sender for SES's `FromEmailAddress`. Non-ASCII display names are RFC 2047
 * encoded, which SES requires; ASCII names are quoted.
 */
export function formatSender(sender: SenderAddress): string {
  if (sender.name === undefined) {
    return sender.address;
  }
  // oxlint-disable-next-line no-control-regex
  const isAscii = /^[\x20-\x7e]*$/.test(sender.name);
  const name = isAscii
    ? `"${sender.name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    : `=?UTF-8?B?${Buffer.from(sender.name, 'utf8').toString('base64')}?=`;
  return `${name} <${sender.address}>`;
}
