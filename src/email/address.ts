import { domainToASCII } from 'node:url';

/** RFC 5321 caps a forward path at 256 octets; Bitwarden caps emails at 256 characters. */
const MAX_ADDRESS_LENGTH = 256;

// No whitespace, no control characters and none of the characters that would need quoting in an
// address header. Stricter than RFC 5322 on purpose: quoted local parts and comments are refused.
const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
// Labels of letters, digits and inner hyphens; the top-level label is alphabetic or punycode,
// which also rules out IP addresses.
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;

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
  const rawDomain = address.slice(at + 1);
  // WHATWG host parsing (domainToASCII) silently drops tabs, line breaks and soft hyphens, so
  // refuse whitespace and invisible characters before it runs. An invalid IDN returns ''.
  if (/[\s\p{C}]/u.test(rawDomain)) {
    throw new InvalidEmailAddressError('The domain of the address is not valid.');
  }
  const domain = domainToASCII(rawDomain);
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
  const normalized = `${local}@${domain}`;
  // Punycode can lengthen the domain, so check the length again.
  if (normalized.length > MAX_ADDRESS_LENGTH) {
    throw new InvalidEmailAddressError('The address is too long.');
  }
  return normalized;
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
  const quoted = match ? /^"((?:[^"\\]|\\.)*)"$/.exec(match[1]!.trim()) : null;
  const rawName = match
    ? quoted
      ? quoted[1]!.replace(/\\(.)/g, '$1')
      : match[1]!.trim()
    : undefined;
  const address = normalizeAddress(match ? match[2]! : trimmed);
  if (
    rawName !== undefined &&
    (/[\p{Cc}<>]/u.test(rawName) || (!quoted && rawName.includes('"')))
  ) {
    throw new InvalidEmailAddressError('The sender display name has unsupported characters.');
  }
  if (rawName !== undefined && rawName.length > 64) {
    throw new InvalidEmailAddressError('The sender display name is longer than 64 characters.');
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
    : encodedWords(sender.name);
  return `${name} <${sender.address}>`;
}

/**
 * RFC 2047 encoded words, split so each stays within the 75-character limit: at most 30 UTF-8
 * bytes per word (40 base64 characters plus 12 of framing), never splitting a code point.
 */
function encodedWords(value: string): string {
  const words: string[] = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, 'utf8') > 30) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`)
    .join(' ');
}
