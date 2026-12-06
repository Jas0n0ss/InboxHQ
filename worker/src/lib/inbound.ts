/**
 * Email Routing 收信处理器：email(message, env, ctx)
 *  1. 原始 .eml 存入 R2：emails/{year}/{month}/{message_id}.eml
 *  2. postal-mime 解析正文与附件，附件存入 R2：attachments/{message_id}/{filename}
 *  3. 聚合线程、写入 D1、更新未读数
 *  4. 垃圾邮件筛选：发件人验证（SPF/DKIM/DMARC）+ 拦截 / 安全发件人名单
 */
import PostalMime, { type Address as PMAddress } from 'postal-mime';
import type { Address, Env } from '../env';
import { autoClassifyThread } from './ai-tasks';
import { ensureBootstrap, storeBody, type MailboxRow } from './db';
import { evaluateInbound, parseAuthResults } from './security';
import { applyRules, maybeAutoReply } from './rules';
import { findOrCreateThread, refreshThread, touchContacts } from './threads';
import {
  domainOf,
  fileKeySafeMsgId,
  htmlToText,
  now,
  parseReferences,
  preview,
  safeFilename,
  stripMsgId,
  uid,
  yearMonth,
} from './util';

function flatten(list: PMAddress[] | PMAddress | undefined): Address[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: Address[] = [];
  for (const a of arr) {
    if ('group' in a && Array.isArray(a.group)) {
      for (const g of a.group) if (g.address) out.push({ name: g.name || '', address: g.address.toLowerCase() });
    } else if ('address' in a && a.address) {
      out.push({ name: a.name || '', address: a.address.toLowerCase() });
    }
  }
  return out;
}

/** 未知收件人的 SMTP 拒绝原因：永久 5xx，发件方会生成退信（DSN） */
export const UNKNOWN_RECIPIENT_REJECT = '5.1.1 Recipient address rejected: User unknown';

/** 解析收件邮箱：精确邮箱 → 别名目标 → 显式配置的 Catch-all；都没有则返回 null */
export async function resolveMailbox(env: Env, recipient: string): Promise<MailboxRow | null> {
  let mb = await env.DB.prepare('SELECT * FROM mailboxes WHERE address = ?').bind(recipient).first<MailboxRow>();
  if (mb?.alias_of) mb = await env.DB.prepare('SELECT * FROM mailboxes WHERE id = ?').bind(mb.alias_of).first<MailboxRow>();
  if (mb) return mb;

  const domain = await env.DB.prepare('SELECT catch_all_mailbox_id FROM domains WHERE name = ? AND is_active = 1')
    .bind(domainOf(recipient))
    .first<{ catch_all_mailbox_id: string | null }>();
  if (domain?.catch_all_mailbox_id) {
    return env.DB.prepare('SELECT * FROM mailboxes WHERE id = ?').bind(domain.catch_all_mailbox_id).first<MailboxRow>();
  }
  return null;
}

function rejectUnknownRecipient(message: ForwardableEmailMessage, recipient: string): void {
  console.warn(`inbound rejected unknown recipient: ${recipient}`);
  message.setReject(`${UNKNOWN_RECIPIENT_REJECT} (${recipient})`);
}

export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  let raw: Uint8Array | null = null;
  try {
    await ensureBootstrap(env);
    const recipient = message.to.toLowerCase();
    const mailbox = await resolveMailbox(env, recipient);
    if (!mailbox) {
      rejectUnknownRecipient(message, recipient);
      return;
    }

    // 确认收件人存在后再读原文：未知地址不会占用 R2/内存，SMTP 直接退信
    raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    await processEmail(message, env, ctx, raw, mailbox);
  } catch (e) {
    const err = (e as Error)?.stack || String(e);
    if (!raw) {
      try {
        raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
      } catch {
        console.error('inbound failed before body could be saved', err);
        return;
      }
    }
    const key = `failed/${new Date().toISOString().slice(0, 10)}/${uid('msg')}.eml`;
    console.error(`inbound failed, raw saved to ${key}`, err);
    await env.BUCKET.put(key, raw, {
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: { to: message.to, from: message.from, error: err.slice(0, 1000) },
    });
  }
}

/** 管理员重新导入一封收信失败的邮件（原文在 R2 failed/ 下）。成功后删除失败记录 */
export async function retryFailedEmail(env: Env, key: string): Promise<void> {
  if (!key.startsWith('failed/')) throw new Error('无效的记录');
  const obj = await env.BUCKET.get(key);
  if (!obj) throw new Error('记录不存在');
  const raw = new Uint8Array(await obj.arrayBuffer());
  const meta = obj.customMetadata || {};
  let rejected = '';
  const fake = {
    to: meta.to || '',
    from: meta.from || '',
    setReject: (r: string) => (rejected = r),
  } as unknown as ForwardableEmailMessage;
  await processEmail(fake, env, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext, raw);
  if (rejected) throw new Error(rejected);
  await env.BUCKET.delete(key);
}

async function processEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
  raw: Uint8Array,
  resolved?: MailboxRow,
): Promise<void> {
  const recipient = message.to.toLowerCase();
  let mailbox: MailboxRow | null | undefined = resolved;
  if (!mailbox) {
    await ensureBootstrap(env);
    mailbox = await resolveMailbox(env, recipient);
  }
  if (!mailbox) {
    rejectUnknownRecipient(message, recipient);
    return;
  }

  const parsed = await PostalMime.parse(raw);
  const ts = now();
  const id = uid('msg');
  const messageIdHeader = stripMsgId(parsed.messageId) || `${id}@inboxhq.local`;

  // 去重：同一邮箱重复投递同一 Message-ID 时忽略
  const dup = await env.DB.prepare('SELECT id FROM messages WHERE mailbox_id = ? AND message_id_header = ? LIMIT 1')
    .bind(mailbox.id, messageIdHeader)
    .first();
  if (dup) return;

  const { year, month } = yearMonth(ts);
  // 带上本条记录的 id：同一封信投到多个邮箱时各存一份，删除一份不影响其他
  const rawKey = `emails/${year}/${month}/${fileKeySafeMsgId(messageIdHeader)}-${id}.eml`;
  await env.BUCKET.put(rawKey, raw, { httpMetadata: { contentType: 'message/rfc822' } });

  const from = flatten(parsed.from)[0] || { name: '', address: message.from.toLowerCase() };
  const to = flatten(parsed.to);
  const cc = flatten(parsed.cc);
  const replyTo = flatten(parsed.replyTo)[0]?.address || null;
  const subject = parsed.subject || '(无主题)';
  const inReplyTo = stripMsgId(parsed.inReplyTo);
  const references = parseReferences(parsed.references);
  const text = parsed.text || (parsed.html ? htmlToText(parsed.html) : '');
  const html = parsed.html || null;
  // 和 Outlook 一样按实际收到的时间排序；Date 头由发件人填写，写成未来时间就能一直置顶
  const receivedAt = ts;
  const headers = (parsed.headers || []).map((h) => ({ key: h.key, value: h.value }));
  const auth = parseAuthResults(headers);
  const verdict = await evaluateInbound(env, mailbox.user_id || "", from, auth, headers).catch((e) => {
    console.error('junk filter failed', e);
    return { spam: false, reason: null };
  });

  // 附件
  const usedNames = new Set<string>();
  const attachmentRows: { id: string; filename: string; mime: string; size: number; key: string; cid: string | null; inline: number }[] = [];
  for (const att of parsed.attachments) {
    let name = safeFilename(att.filename || `attachment-${attachmentRows.length + 1}`);
    if (usedNames.has(name)) name = `${attachmentRows.length + 1}-${name}`;
    usedNames.add(name);
    const content =
      typeof att.content === 'string' ? new TextEncoder().encode(att.content) : att.content instanceof Uint8Array ? att.content : new Uint8Array(att.content);
    const key = `attachments/${id}/${name}`;
    await env.BUCKET.put(key, content, {
      httpMetadata: { contentType: att.mimeType || 'application/octet-stream', contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
    });
    attachmentRows.push({
      id: uid('att'),
      filename: name,
      mime: att.mimeType || 'application/octet-stream',
      size: content.byteLength,
      key,
      cid: att.contentId ? att.contentId.replace(/^<|>$/g, '') : null,
      inline: att.disposition === 'inline' || att.related ? 1 : 0,
    });
  }

  const threadId = await findOrCreateThread(env, { mailboxId: mailbox.id, subject, inReplyTo, references, ts: receivedAt });
  const body = await storeBody(env, id, text, html);

  const stmts = [
    env.DB.prepare(
      `INSERT INTO messages (id, thread_id, mailbox_id, message_id_header, in_reply_to, references_header, direction, status,
        from_address, from_name, to_addrs, cc_addrs, reply_to, subject, text_preview, body_text, body_html, body_r2_key, body_mode,
        raw_r2_key, size, is_read, has_attachments, received_at, created_at, updated_at, auth_results)
       VALUES (?, ?, ?, ?, ?, ?, 'inbound', 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      threadId,
      mailbox.id,
      messageIdHeader,
      inReplyTo,
      references.join(' ') || null,
      from.address,
      from.name,
      JSON.stringify(to),
      JSON.stringify(cc),
      replyTo,
      subject,
      preview(text),
      body.body_text,
      body.body_html,
      body.body_r2_key,
      html ? 'html' : 'plain',
      rawKey,
      raw.byteLength,
      attachmentRows.some((a) => !a.inline) ? 1 : 0,
      receivedAt,
      ts,
      ts,
      JSON.stringify(auth),
    ),
    ...attachmentRows.map((a) =>
      env.DB.prepare(
        'INSERT INTO attachments (id, message_id, filename, mime_type, size, r2_key, content_id, is_inline, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(a.id, id, a.filename, a.mime, a.size, a.key, a.cid, a.inline, ts),
    ),
    // 新回复到达时自动移出归档
    env.DB.prepare('UPDATE threads SET is_archived = 0 WHERE id = ?').bind(threadId),
  ];
  await env.DB.batch(stmts);
  const incoming = { from, to, cc, subject, text };
  // 规则出错不能让整封信入库失败（失败会进 failed/ 被重投）
  if (!verdict.spam && mailbox.user_id) await applyRules(env, mailbox.user_id, threadId, id, incoming).catch((e) => console.error('rules failed', e));
  await refreshThread(env, threadId);
  if (verdict.spam) {
    await env.DB.prepare('UPDATE threads SET ai_is_spam = 1, spam_reason = ?, spam_at = ? WHERE id = ?').bind(verdict.reason, ts, threadId).run();
  } else if (mailbox.user_id) {
    ctx.waitUntil(
      maybeAutoReply(env, mailbox.user_id, mailbox, { ...incoming, messageId: messageIdHeader, references, headers }).catch((e) => console.error('auto reply failed', e)),
    );
  }
  // 垃圾邮件发件人不自动加入通讯录
  if (!verdict.spam) await touchContacts(env, mailbox.user_id, [from], [mailbox.address]);

  if (!verdict.spam && (env.AI_AUTO_CLASSIFY || '').toLowerCase() === 'true') {
    ctx.waitUntil(autoClassifyThread(env, threadId, mailbox.user_id).catch((e) => console.error('auto classify failed', e)));
  }
}
