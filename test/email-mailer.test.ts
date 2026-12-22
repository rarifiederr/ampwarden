import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvalidEmailAddressError,
  formatSender,
  normalizeAddress,
  parseSender,
} from '../src/email/address';
import type { EmailMessage } from '../src/email/layout';
import {
  Mailer,
  type MailTransport,
  SES_CLIENT_CONFIG,
  SesTransport,
  mailerFromEnv,
} from '../src/email/mailer';
import { sampleData } from '../src/email/samples';

const VAULT = 'https://vault.example.test';

function recordingTransport(result: { messageId?: string } | Error = { messageId: 'msg-1' }) {
  const sent: { to: string; message: EmailMessage }[] = [];
  const transport: MailTransport = {
    async send(to, message) {
      sent.push({ to, message });
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { sent, transport };
}

const throwingLog = () => {
  throw new Error('log sink down');
};

function recordingLog() {
  const records: Record<string, unknown>[] = [];
  return { records, log: (record: Record<string, unknown>) => void records.push(record) };
}

function fakeSes(response: unknown = { MessageId: 'ses-1' }) {
  const commands: SendEmailCommand[] = [];
  return {
    commands,
    client: {
      send: async (command: SendEmailCommand) => {
        commands.push(command);
        if (response instanceof Error) throw response;
        return response;
      },
    } as never,
  };
}

describe('Mailer', () => {
  it('renders the template and sends it to the normalized address', async () => {
    const { sent, transport } = recordingTransport();
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, vaultUrl: VAULT, log });
    const result = await mailer.send('User@Bücher.Example', 'twoFactorEmail', { token: '424242' });
    expect(result).toEqual({ ok: true, messageId: 'msg-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('User@xn--bcher-kva.example');
    expect(sent[0]!.message.subject).toBe('Your two-step login code');
    expect(sent[0]!.message.text).toContain('424242');
    expect(records).toEqual([
      { level: 'info', msg: 'mail.sent', template: 'twoFactorEmail', messageId: 'msg-1' },
    ]);
  });

  it('reports disabled, and sends nothing, without a transport', async () => {
    const { records, log } = recordingLog();
    const mailer = new Mailer({ log });
    expect(mailer.enabled).toBe(false);
    expect(await mailer.send('user@example.com', 'welcome', {})).toEqual({
      ok: false,
      reason: 'disabled',
    });
    expect(records).toEqual([{ level: 'warn', msg: 'mail.disabled', template: 'welcome' }]);
  });

  it('refuses an invalid recipient without sending', async () => {
    const { sent, transport } = recordingTransport();
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, log });
    expect(await mailer.send('not-an-address', 'welcome', {})).toEqual({
      ok: false,
      reason: 'invalid-recipient',
    });
    expect(sent).toHaveLength(0);
    expect(JSON.stringify(records)).not.toContain('not-an-address');
  });

  it('reports not-configured for a template with links and no vault URL', async () => {
    const { sent, transport } = recordingTransport();
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, log });
    const result = await mailer.send('user@example.com', 'verifyEmail', sampleData.verifyEmail);
    expect(result).toEqual({ ok: false, reason: 'not-configured' });
    expect(sent).toHaveLength(0);
    expect(records[0]).toMatchObject({ level: 'error', msg: 'mail.not_configured' });
  });

  it('reports render-failed, without throwing, when a template throws', async () => {
    const { transport } = recordingTransport();
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, vaultUrl: VAULT, log });
    const result = await mailer.send('user@example.com', 'newDeviceLogin', {
      ...sampleData.newDeviceLogin,
      date: new Date(Number.NaN),
    });
    expect(result).toEqual({ ok: false, reason: 'render-failed' });
    expect(records[0]).toEqual({
      level: 'error',
      msg: 'mail.render_failed',
      template: 'newDeviceLogin',
      errorName: 'RangeError',
    });
  });

  it('does not throw or retry when sending fails, and logs only the error name', async () => {
    const failure = Object.assign(new Error('Email address is not verified: user@example.com'), {
      name: 'MessageRejected',
    });
    const { sent, transport } = recordingTransport(failure);
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, vaultUrl: VAULT, log });
    const result = await mailer.send('user@example.com', 'twoFactorEmail', { token: '424242' });
    expect(result).toEqual({ ok: false, reason: 'send-failed' });
    expect(sent).toHaveLength(1);
    expect(records).toEqual([
      {
        level: 'error',
        msg: 'mail.failed',
        template: 'twoFactorEmail',
        errorName: 'MessageRejected',
      },
    ]);
  });

  it('copes with non-Error rejections from the transport', async () => {
    const { log, records } = recordingLog();
    const transport: MailTransport = { send: () => Promise.reject('boom') };
    const mailer = new Mailer({ transport, log });
    expect(await mailer.send('user@example.com', 'test', {})).toEqual({
      ok: false,
      reason: 'send-failed',
    });
    expect(records[0]).toMatchObject({ errorName: 'string' });
  });

  it('never logs addresses, tokens or message content', async () => {
    const { transport } = recordingTransport();
    const { records, log } = recordingLog();
    const mailer = new Mailer({ transport, vaultUrl: VAULT, log });
    await mailer.send('secret.person@example.com', 'registerVerifyEmail', {
      email: 'secret.person@example.com',
      token: 'secret-token',
    });
    const logged = JSON.stringify(records);
    expect(logged).not.toContain('secret');
    expect(logged).not.toContain('Verify your email');
  });

  it('still returns a result when the logger throws', async () => {
    const { transport } = recordingTransport();
    expect(await new Mailer({ log: throwingLog }).send('user@example.com', 'test', {})).toEqual({
      ok: false,
      reason: 'disabled',
    });
    expect(
      await new Mailer({ transport, log: throwingLog }).send('user@example.com', 'test', {}),
    ).toEqual({
      ok: true,
      messageId: 'msg-1',
    });
  });

  it('normalizes and checks a vault URL given directly', async () => {
    const { sent, transport } = recordingTransport();
    const mailer = new Mailer({
      transport,
      vaultUrl: 'https://vault.example.test/path',
      log: () => {},
    });
    await mailer.send('user@example.com', 'verifyEmail', sampleData.verifyEmail);
    expect(sent[0]!.message.text).toContain('https://vault.example.test/#/verify-email/?');
    expect(() => new Mailer({ vaultUrl: 'http://vault.example.test' })).toThrow('https');
  });

  it('reports ok without a message id when the transport returns none', async () => {
    const { transport } = recordingTransport({});
    const mailer = new Mailer({ transport, log: () => {} });
    expect(await mailer.send('user@example.com', 'test', {})).toEqual({ ok: true });
  });
});

describe('SesTransport', () => {
  it('sends simple UTF-8 content from the formatted sender', async () => {
    const { commands, client } = fakeSes();
    const transport = new SesTransport({
      sender: parseSender('Ampwarden <no-reply@example.test>'),
      client,
    });
    const result = await transport.send('user@example.com', {
      subject: 'S',
      text: 'T',
      html: '<p>H</p>',
    });
    expect(result).toEqual({ messageId: 'ses-1' });
    expect(commands[0]!.input).toEqual({
      FromEmailAddress: '"Ampwarden" <no-reply@example.test>',
      Destination: { ToAddresses: ['user@example.com'] },
      Content: {
        Simple: {
          Subject: { Data: 'S', Charset: 'UTF-8' },
          Body: {
            Text: { Data: 'T', Charset: 'UTF-8' },
            Html: { Data: '<p>H</p>', Charset: 'UTF-8' },
          },
        },
      },
    });
  });

  it('names the configuration set when one is configured', async () => {
    const { commands, client } = fakeSes({});
    const transport = new SesTransport({
      sender: parseSender('no-reply@example.test'),
      configurationSet: 'ampwarden',
      client,
    });
    expect(
      await transport.send('user@example.com', { subject: 'S', text: 'T', html: 'H' }),
    ).toEqual({});
    expect(commands[0]!.input.ConfigurationSetName).toBe('ampwarden');
    expect(commands[0]!.input.FromEmailAddress).toBe('no-reply@example.test');
  });

  it('propagates SES errors to the Mailer', async () => {
    const { client } = fakeSes(Object.assign(new Error('x'), { name: 'TooManyRequestsException' }));
    const transport = new SesTransport({ sender: parseSender('no-reply@example.test'), client });
    await expect(
      transport.send('user@example.com', { subject: 'S', text: 'T', html: 'H' }),
    ).rejects.toThrow('x');
  });

  it('builds a real SES client when none is given', () => {
    const transport = new SesTransport({ sender: parseSender('no-reply@example.test') });
    expect(transport).toBeInstanceOf(SesTransport);
  });

  it('makes one attempt, with timeouts that actually abort', () => {
    expect(SES_CLIENT_CONFIG).toEqual({
      maxAttempts: 1,
      requestHandler: {
        connectionTimeout: 1_000,
        requestTimeout: 3_000,
        throwOnRequestTimeout: true,
      },
    });
  });

  describe('against an SES endpoint that never answers', () => {
    let server: Server | undefined;
    afterEach(() => {
      server?.closeAllConnections();
      server?.close();
    });

    it('gives up after the request timeout, without retrying', async () => {
      let requests = 0;
      server = createServer(() => {
        requests += 1; // accept the request and never respond
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const client = new SESv2Client({
        ...SES_CLIENT_CONFIG,
        region: 'us-west-2',
        endpoint: `http://127.0.0.1:${port}`,
        credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'test' },
      });
      const { records, log } = recordingLog();
      const mailer = new Mailer({
        transport: new SesTransport({ sender: parseSender('no-reply@example.test'), client }),
        log,
      });
      const started = Date.now();
      expect(await mailer.send('user@example.com', 'test', {})).toEqual({
        ok: false,
        reason: 'send-failed',
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(2_900);
      expect(elapsed).toBeLessThan(6_000);
      expect(requests).toBe(1);
      expect(records[0]).toMatchObject({ msg: 'mail.failed', errorName: 'TimeoutError' });
    }, 10_000);
  });
});

describe('mailerFromEnv', () => {
  it('is disabled without MAIL_FROM', () => {
    expect(mailerFromEnv({}).enabled).toBe(false);
    expect(mailerFromEnv({ MAIL_FROM: '  ' }).enabled).toBe(false);
  });

  it('sends through SES with the configured sender, configuration set and vault URL', async () => {
    const { commands, client } = fakeSes();
    const mailer = mailerFromEnv(
      {
        MAIL_FROM: 'Ampwarden <no-reply@example.test>',
        MAIL_CONFIGURATION_SET: 'ampwarden-events',
        VAULT_ORIGIN: 'https://vault.example.test/',
      },
      { client, log: () => {} },
    );
    expect(mailer.enabled).toBe(true);
    const result = await mailer.send('user@example.com', 'verifyEmail', sampleData.verifyEmail);
    expect(result).toEqual({ ok: true, messageId: 'ses-1' });
    const input = commands[0]!.input;
    expect(input.ConfigurationSetName).toBe('ampwarden-events');
    expect(input.Content?.Simple?.Body?.Text?.Data).toContain(
      'https://vault.example.test/#/verify-email/?userId=',
    );
  });

  it('throws on a malformed sender or vault URL, so a bad deploy fails at cold start', () => {
    expect(() => mailerFromEnv({ MAIL_FROM: 'nobody' })).toThrow(InvalidEmailAddressError);
    expect(() => mailerFromEnv({ VAULT_ORIGIN: 'http://vault.example.test' })).toThrow('https');
  });
});

describe('addresses', () => {
  it.each([
    ['user@example.com', 'user@example.com'],
    ['User.Name+tag@Example.COM', 'User.Name+tag@example.com'],
    ['user@bücher.example', 'user@xn--bcher-kva.example'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeAddress(input)).toBe(expected);
  });

  it.each([
    '',
    'user',
    '@example.com',
    'user@',
    'user@localhost',
    'us er@example.com',
    'user@exa mple.com',
    'user\r\n@example.com',
    'user@example.com\r\nBcc: x@example.com',
    '"quoted"@example.com',
    '.user@example.com',
    'user.@example.com',
    'us..er@example.com',
    'üser@example.com',
    'user@-example.com',
    `${'a'.repeat(65)}@example.com`,
    `user@${'a'.repeat(250)}.com`,
    'a@b@example.com',
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`,
    'user@example.com\n',
    'user@exam\tple.com',
    'user@example.co\u00AD',
    'user@example.com ',
    'user@ab.-com',
    'user@ab.c-',
    'user@10.0.0.10',
    'user@example.123',
  ])('refuses %j', (input) => {
    expect(() => normalizeAddress(input)).toThrow(InvalidEmailAddressError);
  });

  it('parses senders with and without a display name', () => {
    expect(parseSender('no-reply@Example.test')).toEqual({
      address: 'no-reply@example.test',
      domain: 'example.test',
    });
    expect(parseSender(' Ampwarden <no-reply@example.test> ')).toEqual({
      name: 'Ampwarden',
      address: 'no-reply@example.test',
      domain: 'example.test',
    });
    expect(parseSender('"Vault, Inc" <no-reply@example.test>').name).toBe('Vault, Inc');
    expect(parseSender('<no-reply@example.test>')).toEqual({
      address: 'no-reply@example.test',
      domain: 'example.test',
    });
  });

  it('unescapes quoted display names', () => {
    const sender = parseSender('"Foo \\"Bar\\" \\\\ baz" <a@example.test>');
    expect(sender.name).toBe('Foo "Bar" \\ baz');
    expect(formatSender(sender)).toBe('"Foo \\"Bar\\" \\\\ baz" <a@example.test>');
  });

  it('refuses stray quotes and display names over 64 characters', () => {
    expect(() => parseSender('"Foo <a@example.test>')).toThrow(InvalidEmailAddressError);
    expect(() => parseSender(`${'n'.repeat(65)} <a@example.test>`)).toThrow('64');
  });

  it('splits long non-ASCII display names into encoded words of at most 75 characters', () => {
    const name = 'Ä'.repeat(40);
    const formatted = formatSender(parseSender(`${name} <a@example.test>`));
    const words = formatted.replace(' <a@example.test>', '').split(' ');
    expect(words.length).toBeGreaterThan(1);
    for (const word of words) {
      expect(word.length).toBeLessThanOrEqual(75);
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    }
    const decoded = words
      .map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8'))
      .join('');
    expect(decoded).toBe(name);
  });

  it('refuses display names with control characters or angle brackets', () => {
    expect(() => parseSender('Evil\r\nBcc: x <no-reply@example.test>')).toThrow(
      InvalidEmailAddressError,
    );
    expect(() => parseSender('a<b <no-reply@example.test>')).toThrow(InvalidEmailAddressError);
  });

  it('quotes ASCII display names and RFC 2047 encodes others', () => {
    expect(
      formatSender({
        name: 'Say "hi" \\ there',
        address: 'a@example.test',
        domain: 'example.test',
      }),
    ).toBe('"Say \\"hi\\" \\\\ there" <a@example.test>');
    expect(formatSender(parseSender('Ampwarden <a@example.test>'))).toBe(
      '"Ampwarden" <a@example.test>',
    );
    expect(formatSender(parseSender('Tresor Zürich <a@example.test>'))).toBe(
      `=?UTF-8?B?${Buffer.from('Tresor Zürich').toString('base64')}?= <a@example.test>`,
    );
  });
});
