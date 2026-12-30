/**
 * 发信渠道封装。默认 Resend（https://resend.com/docs/api-reference/emails/send-email）。
 * SEND_PROVIDER=log 时仅记录不真正发送，便于本地开发调试。
 *
 * 附件不再整体读进内存：发送请求体是一个带固定长度的流，
 * 边读 R2 边做 base64 编码，避免大附件把 Worker 内存打满或请求体翻倍。
 */
import type { Address, Env } from '../env';
import { HttpError } from './auth';
import { base64EncodedLength, writeBase64Stream } from './base64';
import { normalizeAttachment, openAttachmentStream, prepareResendAttachments, validateAttachments, type OutgoingAttachment } from './attachments';
import { formatAddress } from './util';

export interface OutgoingEmail {
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo?: string | null;
  subject: string;
  text: string;
  html?: string | null; // 为空表示纯文本邮件（原样发送模式）
  headers: Record<string, string>;
  attachments: OutgoingAttachment[];
}

export interface SendResult {
  provider: string;
  providerId: string | null;
  /** 实际发送的附件（个别格式会自动打包成 zip） */
  attachments: OutgoingAttachment[];
}

/** Resend 限制整封邮件 40MB（附件按 base64 后计算），这里按十进制留出 1MB 给 JSON、头字段等开销 */
const MAX_RESEND_ENCODED_BYTES = 39_000_000;

export async function sendEmail(env: Env, mail: OutgoingEmail): Promise<SendResult> {
  const provider = (env.SEND_PROVIDER || 'resend').toLowerCase();
  if (provider !== 'resend' && provider !== 'log') throw new HttpError(500, `不支持的发信渠道：${provider}`);

  const incoming = mail.attachments.map((a) => normalizeAttachment(a));
  validateAttachments(incoming);
  // 打包成 zip 只会增加少量头部字节，不再按原始附件上限重复校验；provider 的编码后大小由 sendViaResend 兜底
  const attachments = provider === 'resend' ? await prepareResendAttachments(env, incoming) : incoming;
  const prepared = { ...mail, attachments };

  if (provider === 'log') {
    console.log('[send:log]', JSON.stringify({ ...prepared, attachments: attachments.map((a) => a.filename) }));
    return { provider, providerId: `log_${crypto.randomUUID()}`, attachments };
  }
  const result = await sendViaResend(env, prepared);
  return { ...result, attachments };
}

async function sendViaResend(env: Env, mail: OutgoingEmail): Promise<{ provider: string; providerId: string | null }> {
  if (!env.RESEND_API_KEY) throw new HttpError(400, 'RESEND_API_KEY 未配置，无法发信。请执行 wrangler secret put RESEND_API_KEY');
  ensureEncodedSize(mail);

  const body: Record<string, unknown> = {
    from: formatAddress(mail.from),
    to: mail.to.map(formatAddress),
    subject: mail.subject,
    text: mail.text,
    headers: mail.headers,
  };
  if (mail.cc.length) body.cc = mail.cc.map(formatAddress);
  if (mail.bcc.length) body.bcc = mail.bcc.map(formatAddress);
  if (mail.replyTo) body.reply_to = mail.replyTo;
  if (mail.html) body.html = mail.html;

  // 网络错误、429 和 5xx 自动重试；同一封信带同一个 Idempotency-Key，Resend 24 小时内不会重复发出
  const idemKey = mail.headers?.['X-Entity-Ref-ID'] || crypto.randomUUID();
  const headers = { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': idemKey };
  const apiUrl = `${(env.RESEND_API_URL || 'https://api.resend.com').replace(/\/+$/, '')}/emails`;
  let res: Response | null = null;
  let data: { id?: string; message?: string; name?: string } = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 1500));
    try {
      // 每次重试都重新打开附件流，body 不能被重复消费
      const payload = mail.attachments.length ? resendStreamBody(env, body, mail.attachments) : JSON.stringify(body);
      // 包成 Request，FixedLengthStream 的长度会被运行时作为 Content-Length 发出
      const init: RequestInit & { duplex?: 'half' } = { method: 'POST', headers, body: payload };
      // 非 Workers 运行时（例如 Node 里的单元测试）对流转请求体要求 duplex；Workers 会忽略这个选项
      if (payload instanceof ReadableStream) init.duplex = 'half';
      const request = new Request(apiUrl, init);
      res = await fetch(request);
    } catch (e) {
      if (attempt === 2) throw new HttpError(502, `无法连接 Resend：${(e as Error).message}`);
      continue;
    }
    data = (await res.json().catch(() => ({}))) as typeof data;
    if (res.ok || (res.status !== 429 && res.status < 500)) break;
  }
  if (!res?.ok) throw new HttpError(502, `Resend 发信失败（${res?.status}）：${data.message || data.name || '未知错误'}`);
  return { provider: 'resend', providerId: data.id || null };
}

function ensureEncodedSize(mail: OutgoingEmail): void {
  const enc = new TextEncoder();
  const total =
    mail.attachments.reduce((n, a) => n + base64EncodedLength(a.size), 0) +
    base64EncodedLength(enc.encode(mail.text).byteLength) +
    (mail.html ? base64EncodedLength(enc.encode(mail.html).byteLength) : 0);
  if (total > MAX_RESEND_ENCODED_BYTES) {
    throw new HttpError(413, '邮件编码后超过 40MB，请减少附件或正文大小');
  }
}

/**
 * 构造 `{"from":...,"attachments":[{"filename":...,"content":"<base64>"}]}`。
 * 使用 FixedLengthStream 让运行时自动带上 Content-Length，附件内容按块编码。
 * `content_type` 故意不传，让 Resend 按文件扩展名推导，避免类型与扩展名不一致被静默丢弃。
 */
function resendStreamBody(env: Env, base: Record<string, unknown>, attachments: OutgoingAttachment[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const baseJson = JSON.stringify(base);
  const head = `${baseJson.slice(0, -1)},"attachments":[`;
  const tail = ']}';
  const entries = attachments.map((a, i) => ({
    attachment: a,
    prefix: `${i ? ',' : ''}{"filename":${JSON.stringify(a.filename)},"content":"`,
    suffix: '"}',
    base64Length: base64EncodedLength(a.size),
  }));
  let length = enc.encode(head).byteLength + enc.encode(tail).byteLength;
  for (const e of entries) length += enc.encode(e.prefix).byteLength + e.base64Length + enc.encode(e.suffix).byteLength;

  const { readable, writable } = new FixedLengthStream(length);
  const writer = writable.getWriter();
  void (async () => {
    try {
      await writer.write(enc.encode(head));
      for (const e of entries) {
        await writer.write(enc.encode(e.prefix));
        const source = await openAttachmentStream(env, e.attachment);
        await writeBase64Stream(source, (chunk) => writer.write(chunk));
        await writer.write(enc.encode(e.suffix));
      }
      await writer.write(enc.encode(tail));
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch(() => {});
    }
  })();
  return readable;
}
