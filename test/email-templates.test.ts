import { describe, expect, it } from 'vitest';
import { escapeHtml, render, singleLine } from '../src/email/layout';
import { MailConfigError, normalizeVaultUrl, vaultLink } from '../src/email/links';
import { sampleData } from '../src/email/samples';
import { type TemplateName, formatDate, templates } from '../src/email/templates';

const VAULT = 'https://vault.example.test';
const names = Object.keys(templates) as TemplateName[];
const renderSample = <K extends TemplateName>(
  name: K,
  data = sampleData[name],
  vaultUrl: string | null = VAULT,
) => render(templates[name](data, vaultUrl ?? undefined), vaultUrl ?? undefined);

/** Returns the web vault link in a text body, parsed into its hash route and query. */
function vaultLinkIn(text: string): { route: string; params: URLSearchParams } {
  const match = new RegExp(`${VAULT}/#/(\\S+)`).exec(text);
  expect(match).not.toBeNull();
  const [route, query = ''] = match![1]!.split('?');
  return { route: route!, params: new URLSearchParams(query) };
}

describe('every template', () => {
  it('has sample data', () => {
    expect(Object.keys(sampleData).toSorted()).toEqual(names.toSorted());
  });

  it.each(names)('%s renders a subject, a text body and a complete HTML document', (name) => {
    const message = renderSample(name);
    expect(message.subject.length).toBeGreaterThan(0);
    expect(message.subject).not.toMatch(/[\r\n]/);
    expect(message.text).toContain(`This email was sent by the Ampwarden server at ${VAULT}.`);
    expect(message.text).not.toMatch(/undefined|null|\[object Object\]|NaN/);
    expect(message.html).toMatch(/^<!doctype html><html>/);
    expect(message.html).toMatch(/<\/html>$/);
    expect(message.html).toContain(`<title>${escapeHtml(message.subject)}</title>`);
    expect(message.html).not.toMatch(/undefined|\[object Object\]|NaN/);
    expect(message.text).not.toMatch(/bitwarden/i);
    expect(message.html).not.toMatch(/bitwarden/i);
  });

  it.each(names)('%s escapes markup in user-supplied values', (name) => {
    const hostile = '<script>alert(1)</script>"\'&';
    const data = Object.fromEntries(
      Object.entries(sampleData[name]).map(([key, value]) => [
        key,
        typeof value === 'string' ? hostile : value,
      ]),
    );
    const message = renderSample(name, data as never);
    expect(message.html).not.toContain('<script>');
    expect(message.html).not.toMatch(/="[^"]*"'/);
  });
});

describe('links', () => {
  it('finish-signup carries email, token and fromEmail, like Vaultwarden', () => {
    const { route, params } = vaultLinkIn(renderSample('registerVerifyEmail').text);
    expect(route).toBe('finish-signup/');
    expect(Object.fromEntries(params)).toEqual({
      email: 'new.user+tag@example.com',
      token: 'sample-register-token',
      fromEmail: 'true',
    });
  });

  it('encodes a plus sign in the address, so it does not turn into a space', () => {
    expect(renderSample('registerVerifyEmail').text).toContain(
      'email=new.user%2Btag%40example.com',
    );
  });

  it('verify-email carries userId and token', () => {
    const { route, params } = vaultLinkIn(renderSample('verifyEmail').text);
    expect(route).toBe('verify-email/');
    expect(Object.fromEntries(params)).toEqual({
      userId: sampleData.verifyEmail.userId,
      token: 'sample-verify-token',
    });
  });

  it('verify-recover-delete carries userId, token and email', () => {
    const { route, params } = vaultLinkIn(renderSample('deleteAccount').text);
    expect(route).toBe('verify-recover-delete');
    expect(Object.fromEntries(params)).toEqual({
      userId: sampleData.deleteAccount.userId,
      token: 'sample-delete-token',
      email: 'user@example.com',
    });
  });

  it('accept-organization carries every parameter the web vault requires', () => {
    const { route, params } = vaultLinkIn(renderSample('orgInvite').text);
    expect(route).toBe('accept-organization/');
    expect(Object.fromEntries(params)).toEqual({
      email: 'invitee@example.com',
      organizationName: 'Family & Friends',
      organizationId: sampleData.orgInvite.orgId,
      organizationUserId: sampleData.orgInvite.memberId,
      token: 'sample-invite-token',
      initOrganization: 'false',
      orgUserHasExistingUser: 'false',
    });
    const existing = renderSample('orgInvite', {
      ...sampleData.orgInvite,
      hasExistingAccount: true,
    });
    expect(vaultLinkIn(existing.text).params.get('orgUserHasExistingUser')).toBe('true');
  });

  it('accept-emergency carries id, name, email and token', () => {
    const { route, params } = vaultLinkIn(renderSample('emergencyAccessInvite').text);
    expect(route).toBe('accept-emergency/');
    expect(Object.fromEntries(params)).toEqual({
      id: sampleData.emergencyAccessInvite.emergencyAccessId,
      name: 'Alex Example',
      email: 'contact@example.com',
      token: 'sample-emergency-token',
    });
  });

  it('puts the same, escaped link in the HTML button', () => {
    const message = renderSample('orgInvite');
    const url = /Accept invitation: (\S+)/.exec(message.text)![1]!;
    expect(message.html).toContain(`href="${escapeHtml(url)}"`);
    expect(message.html).toContain('&amp;organizationName=Family+%26+Friends');
  });

  it('refuses templates with links when no vault URL is configured', () => {
    expect(() => renderSample('registerVerifyEmail', sampleData.registerVerifyEmail, null)).toThrow(
      MailConfigError,
    );
  });

  it('sends templates without links when no vault URL is configured', () => {
    const message = renderSample('twoFactorEmail', sampleData.twoFactorEmail, null);
    expect(message.text).toContain('123456');
    expect(message.text).toContain('This email was sent by an Ampwarden server.');
    expect(renderSample('welcome', {}, null).text).not.toContain('Open the web vault');
  });

  it('builds links without a query string', () => {
    expect(vaultLink(VAULT, 'settings')).toBe(`${VAULT}/#/settings`);
  });
});

describe('normalizeVaultUrl', () => {
  it.each([
    ['https://vault.example.test', 'https://vault.example.test'],
    ['https://vault.example.test/', 'https://vault.example.test'],
    ['https://Vault.Example.test/some/path?x=1', 'https://vault.example.test'],
    ['http://localhost:8080', 'http://localhost:8080'],
  ])('%s becomes %s', (input, expected) => {
    expect(normalizeVaultUrl(input)).toBe(expected);
  });

  it.each([
    'http://vault.example.test',
    'not a url',
    'javascript:alert(1)',
    'ftp://vault.example.test',
  ])('refuses %s', (input) => {
    expect(() => normalizeVaultUrl(input)).toThrow(MailConfigError);
  });
});

describe('template content', () => {
  it('shows the two-step and email-change codes', () => {
    expect(renderSample('twoFactorEmail').text).toContain('\n123456\n');
    expect(renderSample('changeEmail').html).toContain('654321');
  });

  it('shows the password hint, or says there is none', () => {
    expect(renderSample('passwordHint').text).toContain('Hint: the usual, plus the year');
    for (const hint of [null, '   ']) {
      const text = renderSample('passwordHint', { hint }).text;
      expect(text).toContain('your account has no hint set');
      expect(text).not.toContain('Hint:');
    }
  });

  it('lists the new device details with a UTC date', () => {
    const text = renderSample('newDeviceLogin').text;
    expect(text).toContain('Date: Tuesday, December 22, 2026 at 12:41 AM UTC');
    expect(text).toContain('Device type: Firefox Extension');
    expect(text).toContain('IP address: 192.0.2.10');
  });

  it('keeps user-supplied names on one line, in the body and the subject', () => {
    const message = renderSample('orgInvite', {
      ...sampleData.orgInvite,
      orgName: 'Evil\r\nBcc: x@example.com',
    });
    expect(message.subject).toBe('Join Evil Bcc: x@example.com');
    expect(message.text).toContain('the organization Evil Bcc: x@example.com.');
  });

  it('pluralizes emergency access waiting periods', () => {
    expect(renderSample('emergencyAccessRecoveryInitiated').text).toContain('in 7 days');
    expect(renderSample('emergencyAccessRecoveryReminder').text).toContain('in 1 day.');
    expect(renderSample('emergencyAccessRecoveryReminder').text).toContain(
      'to take over your account',
    );
    expect(renderSample('emergencyAccessRecoveryInitiated').text).toContain('to view your account');
  });

  it('formats dates in UTC', () => {
    expect(formatDate(new Date('2026-07-04T23:30:00Z'))).toBe(
      'Saturday, July 4, 2026 at 11:30 PM UTC',
    );
  });
});

describe('layout helpers', () => {
  it('escapes the five HTML metacharacters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('turns control and line-separator characters into single spaces', () => {
    expect(singleLine(' a\r\n\tb\u2028c\u0000 ')).toBe('a b c');
  });
});
