/**
 * 构建标准 RFC 5322 / MIME 报文，用于发件归档到 R2（.eml）
 */
import type { Address } from '../env';
import { base64EncodedLength, bytesToStream, writeBase64Stream } from './base64';
import { bytesToBase64, formatAddress, safeContentType } from './util';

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

export interface MimeAttachmentSource {
  filename: string;
  contentType: string;
  size: number;
  open: () => Promise<ReadableStream<Uint8Array>> | ReadableStream<Uint8Array>;
}

export interface MimeStreamInput extends Omit<MimeInput, 'attachments'> {
  attachments: MimeAttachmentSource[];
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

function attachmentHeaders(a: { filename: string; contentType: string }): string {
  const name = encodeWord(a.filename).replace(/"/g, '');
  const contentType = safeContentType(a.contentType);
  return [
    `Content-Type: ${contentType}; name="${name}"`,
    `Content-Disposition: attachment; filename="${name}"`,
    'Content-Transfer-Encoding: base64',
  ].join('\r\n');
}

function buildEnvelope(input: Omit<MimeInput, 'attachments'>): { headers: string[]; bodyPart: string } {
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
  return { headers, bodyPart };
}

export function buildMime(input: MimeInput): string {
  const { headers, bodyPart } = buildEnvelope(input);

  if (!input.attachments.length) {
    return `${headers.join('\r\n')}\r\n${bodyPart}\r\n`;
  }
  const mb = boundary();
  const parts = [`--${mb}`, bodyPart];
  for (const a of input.attachments) {
    parts.push(
      `--${mb}`,
      [attachmentHeaders(a), '', b64Body(a.content)].join('\r\n'),
    );
  }
  parts.push(`--${mb}--`);
  return `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mb}"\r\n\r\n${parts.join('\r\n')}\r\n`;
}

/**
 * 与 buildMime 生成相同的 RFC 822 报文，但附件内容从流里读取，
 * 边读边 base64 写入，避免整封邮件在 Worker 内存里拼接。
 */
export function buildMimeStream(input: MimeStreamInput): { stream: ReadableStream<Uint8Array>; length: number } {
  const enc = new TextEncoder();
  const { headers, bodyPart } = buildEnvelope(input);
  if (!input.attachments.length) {
    const text = `${headers.join('\r\n')}\r\n${bodyPart}\r\n`;
    return { stream: bytesToStream(enc.encode(text)), length: enc.encode(text).byteLength };
  }

  const mb = boundary();
  const head = `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mb}"\r\n\r\n--${mb}\r\n${bodyPart}\r\n`;
  const tail = `--${mb}--\r\n`;
  const parts = input.attachments.map((a) => ({
    source: a,
    prefix: `--${mb}\r\n${attachmentHeaders(a)}\r\n\r\n`,
    b64Length: base64EncodedLength(a.size, 76),
  }));
  let length = enc.encode(head).byteLength + enc.encode(tail).byteLength;
  for (const p of parts) length += enc.encode(p.prefix).byteLength + p.b64Length + 2;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const writeText = (s: string) => writer.write(enc.encode(s));
  void (async () => {
    try {
      await writeText(head);
      for (const p of parts) {
        await writeText(p.prefix);
        const source = await p.source.open();
        await writeBase64Stream(source, (chunk) => writer.write(chunk), { lineLength: 76 });
        await writeText('\r\n');
      }
      await writeText(tail);
      await writer.close();
    } catch (e) {
      await writer.abort(e).catch(() => {});
    }
  })();
  return { stream: readable, length };
}

export { formatAddress };
