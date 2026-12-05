/**
 * 构建标准 RFC 5322 / MIME 报文，用于发件归档到 R2（.eml）
 */
import type { Address } from '../env';
import { bytesToBase64, formatAddress } from './util';

const enc = new TextEncoder();

export interface MimeAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
}

export interface MimeInput {
  from: Address;
  to: Address[];
  cc: Address[];
  replyTo?: string | null;
  subject: string;
  messageId: string;
  inReplyTo?: string | null;
  references?: string[];
  date?: Date;
  text: string;
  html?: string | null;
  attachments: MimeAttachment[];
}

function encodeWord(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `=?UTF-8?B?${bytesToBase64(enc.encode(s))}?=`;
}

function encodeAddress(a: Address): string {
  if (!a.name) return a.address;
  return `${encodeWord(a.name)} <${a.address}>`;
}

function wrap76(b64: string): string {
  return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function b64Body(s: string | Uint8Array): string {
  return wrap76(bytesToBase64(typeof s === 'string' ? enc.encode(s) : s));
}

function boundary(): string {
  return `----=_InboxHQ_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function buildMime(input: MimeInput): string {
  const headers: string[] = [
    `From: ${encodeAddress(input.from)}`,
    input.to.length ? `To: ${input.to.map(encodeAddress).join(', ')}` : '',
    input.cc.length ? `Cc: ${input.cc.map(encodeAddress).join(', ')}` : '',
    input.replyTo ? `Reply-To: ${input.replyTo}` : '',
    `Subject: ${encodeWord(input.subject)}`,
    `Date: ${(input.date || new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${input.messageId}>`,
    input.inReplyTo ? `In-Reply-To: <${input.inReplyTo}>` : '',
    input.references?.length ? `References: ${input.references.map((r) => `<${r}>`).join(' ')}` : '',
    'MIME-Version: 1.0',
    'X-Mailer: InboxHQ',
  ].filter(Boolean);

  const textPart = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Body(input.text)].join('\r\n');
  let bodyPart: string;
  if (input.html) {
    const b = boundary();
    const htmlPart = ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64Body(input.html)].join('\r\n');
    bodyPart = [`Content-Type: multipart/alternative; boundary="${b}"`, '', `--${b}`, textPart, `--${b}`, htmlPart, `--${b}--`].join('\r\n');
  } else {
    bodyPart = textPart;
  }

  if (!input.attachments.length) {
    return `${headers.join('\r\n')}\r\n${bodyPart}\r\n`;
  }
  const mb = boundary();
  const parts = [`--${mb}`, bodyPart];
  for (const a of input.attachments) {
    const name = encodeWord(a.filename).replace(/"/g, '');
    parts.push(
      `--${mb}`,
      [
        `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        b64Body(a.content),
      ].join('\r\n'),
    );
  }
  parts.push(`--${mb}--`);
  return `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mb}"\r\n\r\n${parts.join('\r\n')}\r\n`;
}

export { formatAddress };
