/**
 * Renders an email from a small list of blocks into a subject, a plain-text body and an HTML
 * body. Every value is escaped here, so templates never build HTML themselves.
 */

export interface EmailMessage {
  subject: string;
  text: string;
  html: string;
}

export type Block =
  | { kind: 'paragraph'; text: string }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'code'; value: string }
  | { kind: 'details'; rows: [label: string, value: string][] };

export interface EmailContent {
  subject: string;
  blocks: Block[];
}

export const PRODUCT_NAME = 'Ampwarden';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
}

/**
 * Control characters, including CR and LF, become spaces so a value can't break a header, and
 * format characters (bidi overrides, zero-width spaces) are removed so a value can't display
 * as different text.
 */
export function singleLine(value: string): string {
  return value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
}

/** Longest user-supplied value (a name, a hint) shown in an email. */
export const MAX_VALUE_LENGTH = 100;

/**
 * `singleLine`, then cut to `MAX_VALUE_LENGTH` characters with an ellipsis, so a crafted name
 * can't carry a paragraph of phishing text in mail sent from this server.
 */
export function shortValue(value: string): string {
  const line = singleLine(value);
  const chars = [...line];
  return chars.length > MAX_VALUE_LENGTH
    ? `${chars.slice(0, MAX_VALUE_LENGTH - 1).join('')}…`
    : line;
}

function blockText(block: Block): string {
  switch (block.kind) {
    case 'paragraph':
      return block.text;
    case 'button':
      return `${block.label}: ${block.url}`;
    case 'code':
      return block.value;
    case 'details':
      return block.rows.map(([label, value]) => `${label}: ${shortValue(value)}`).join('\n');
  }
}

const FONT = "font-family: -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;";

function blockHtml(block: Block): string {
  switch (block.kind) {
    case 'paragraph':
      return `<p style="margin: 0 0 16px; line-height: 1.5;">${escapeHtml(block.text)}</p>`;
    case 'button':
      return (
        `<p style="margin: 24px 0;"><a href="${escapeHtml(block.url)}" ` +
        'style="background: #175ddc; color: #ffffff; padding: 10px 18px; border-radius: 4px; ' +
        `text-decoration: none; display: inline-block;">${escapeHtml(block.label)}</a></p>` +
        '<p style="margin: 0 0 16px; font-size: 13px; color: #555555; word-break: break-all;">' +
        `If the button doesn't work, copy this link into your browser: ${escapeHtml(block.url)}</p>`
      );
    case 'code':
      return (
        '<p style="margin: 24px 0; font-size: 24px; letter-spacing: 4px; font-weight: bold; ' +
        `font-family: Menlo, Consolas, monospace;">${escapeHtml(block.value)}</p>`
      );
    case 'details':
      return (
        '<table role="presentation" style="margin: 0 0 16px; border-collapse: collapse;">' +
        block.rows
          .map(
            ([label, value]) =>
              `<tr><td style="padding: 2px 12px 2px 0; color: #555555;">${escapeHtml(label)}</td>` +
              `<td style="padding: 2px 0;">${escapeHtml(shortValue(value))}</td></tr>`,
          )
          .join('') +
        '</table>'
      );
  }
}

/** Renders content into a message. `vaultUrl`, when known, is named in the footer. */
export function render(content: EmailContent, vaultUrl: string | undefined): EmailMessage {
  const subject = singleLine(content.subject);
  const footer = vaultUrl
    ? `This email was sent by the ${PRODUCT_NAME} server at ${vaultUrl}.`
    : `This email was sent by an ${PRODUCT_NAME} server.`;
  const text = [...content.blocks.map(blockText), '--', footer].join('\n\n') + '\n';
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${escapeHtml(subject)}</title></head>` +
    `<body style="margin: 0; padding: 24px; background: #f3f4f6; color: #1f2937; ${FONT}">` +
    '<div style="max-width: 560px; margin: 0 auto; background: #ffffff; padding: 32px; ' +
    'border-radius: 6px;">' +
    `<h1 style="margin: 0 0 24px; font-size: 20px;">${escapeHtml(subject)}</h1>` +
    content.blocks.map(blockHtml).join('') +
    '</div>' +
    '<p style="max-width: 560px; margin: 16px auto 0; font-size: 12px; color: #6b7280;">' +
    `${escapeHtml(footer)}</p></body></html>`;
  return { subject, text, html };
}
