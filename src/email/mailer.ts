import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { formatSender, normalizeAddress, parseSender, type SenderAddress } from './address';
import { type EmailMessage, render } from './layout';
import { MailConfigError, normalizeVaultUrl } from './links';
import { type TemplateData, type TemplateName, templates } from './templates';

/** Delivers a rendered message. Implementations throw on failure; the Mailer catches. */
export interface MailTransport {
  send(to: string, message: EmailMessage): Promise<{ messageId?: string }>;
}

export type MailResult =
  | { ok: true; messageId?: string }
  | {
      ok: false;
      reason: 'disabled' | 'not-configured' | 'invalid-recipient' | 'render-failed' | 'send-failed';
    };

export type LogFn = (record: Record<string, unknown>) => void;

const defaultLog: LogFn = (record) => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

/**
 * One attempt, with short timeouts: email runs inside request handlers, so a slow SES must not
 * hold a login response near the Lambda timeout, and SendEmail has no idempotency token, so a
 * retried request could deliver the same message twice. `throwOnRequestTimeout` is what makes
 * `requestTimeout` abort the request; without it the SDK only logs a warning.
 */
export const SES_CLIENT_CONFIG = {
  maxAttempts: 1,
  requestHandler: { connectionTimeout: 1_000, requestTimeout: 3_000, throwOnRequestTimeout: true },
} as const;

const utf8 = (data: string) => ({ Data: data, Charset: 'UTF-8' });

/** Sends through SES v2 `SendEmail` with the simple (subject, text, HTML) content type. */
export class SesTransport implements MailTransport {
  readonly #client: Pick<SESv2Client, 'send'>;
  readonly #from: string;
  readonly #configurationSet: string | undefined;

  constructor(options: {
    sender: SenderAddress;
    configurationSet?: string;
    client?: Pick<SESv2Client, 'send'>;
  }) {
    this.#from = formatSender(options.sender);
    this.#configurationSet = options.configurationSet;
    this.#client = options.client ?? new SESv2Client(SES_CLIENT_CONFIG);
  }

  async send(to: string, message: EmailMessage): Promise<{ messageId?: string }> {
    const result = await this.#client.send(
      new SendEmailCommand({
        FromEmailAddress: this.#from,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: utf8(message.subject),
            Body: { Text: utf8(message.text), Html: utf8(message.html) },
          },
        },
        ...(this.#configurationSet ? { ConfigurationSetName: this.#configurationSet } : {}),
      }),
    );
    return result.MessageId ? { messageId: result.MessageId } : {};
  }
}

/**
 * Renders templates and sends them. `send` never throws and never retries a failed message:
 * callers (login, registration) carry on whether or not the email went out, and addresses SES
 * suppresses after bounces or complaints are dropped by SES itself. Logs name the template and
 * the error class only, never addresses, tokens or content.
 */
export class Mailer {
  readonly #transport: MailTransport | undefined;
  readonly #vaultUrl: string | undefined;
  readonly #log: LogFn;

  constructor(options: { transport?: MailTransport; vaultUrl?: string; log?: LogFn } = {}) {
    this.#transport = options.transport;
    this.#vaultUrl =
      options.vaultUrl === undefined ? undefined : normalizeVaultUrl(options.vaultUrl);
    const log = options.log ?? defaultLog;
    // A logger that throws must not break send()'s never-throw contract.
    this.#log = (record) => {
      try {
        log(record);
      } catch {
        // Nothing sensible to do: the record is lost.
      }
    };
  }

  /** False when no sender is configured; callers can skip work that only exists to send mail. */
  get enabled(): boolean {
    return this.#transport !== undefined;
  }

  async send<K extends TemplateName>(
    to: string,
    template: K,
    data: TemplateData[K],
  ): Promise<MailResult> {
    if (!this.#transport) {
      this.#log({ level: 'warn', msg: 'mail.disabled', template });
      return { ok: false, reason: 'disabled' };
    }
    let recipient: string;
    try {
      recipient = normalizeAddress(to);
    } catch {
      this.#log({ level: 'warn', msg: 'mail.invalid_recipient', template });
      return { ok: false, reason: 'invalid-recipient' };
    }
    let message: EmailMessage;
    try {
      message = render(templates[template](data, this.#vaultUrl), this.#vaultUrl);
    } catch (error) {
      if (error instanceof MailConfigError) {
        this.#log({ level: 'error', msg: 'mail.not_configured', template });
        return { ok: false, reason: 'not-configured' };
      }
      const errorName = error instanceof Error ? error.name : typeof error;
      this.#log({ level: 'error', msg: 'mail.render_failed', template, errorName });
      return { ok: false, reason: 'render-failed' };
    }
    try {
      const { messageId } = await this.#transport.send(recipient, message);
      this.#log({ level: 'info', msg: 'mail.sent', template, messageId: messageId ?? null });
      return messageId ? { ok: true, messageId } : { ok: true };
    } catch (error) {
      // SDK errors carry a name such as MessageRejected or TooManyRequestsException. Their
      // messages can quote the recipient, so they are not logged.
      const errorName = error instanceof Error ? error.name : typeof error;
      this.#log({ level: 'error', msg: 'mail.failed', template, errorName });
      return { ok: false, reason: 'send-failed' };
    }
  }
}

export interface MailEnv {
  MAIL_FROM?: string;
  MAIL_CONFIGURATION_SET?: string;
  VAULT_ORIGIN?: string;
}

/**
 * Builds the Mailer from the Lambda environment. With no `MAIL_FROM`, mail is disabled (every
 * send reports `disabled`). A malformed setting throws, so a misconfigured deploy fails loudly
 * at cold start instead of dropping mail silently.
 */
export function mailerFromEnv(
  env: MailEnv = process.env,
  options: { client?: Pick<SESv2Client, 'send'>; log?: LogFn } = {},
): Mailer {
  const vaultUrl = env.VAULT_ORIGIN ? normalizeVaultUrl(env.VAULT_ORIGIN) : undefined;
  const from = env.MAIL_FROM?.trim();
  const transport = from
    ? new SesTransport({
        sender: parseSender(from),
        ...(env.MAIL_CONFIGURATION_SET ? { configurationSet: env.MAIL_CONFIGURATION_SET } : {}),
        ...(options.client ? { client: options.client } : {}),
      })
    : undefined;
  return new Mailer({
    ...(transport ? { transport } : {}),
    ...(vaultUrl ? { vaultUrl } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
}
