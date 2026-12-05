/**
 * 写信台：上传附件、发送（Markdown / 原样 双模式）、草稿
 *
 * 双模式约定：
 *  - markdown：body 为 Markdown 源，发送时渲染为 HTML（text/html），并以 Markdown 原文作为 text/plain 回退
 *  - plain   ：body 原样作为 text/plain 发送，不做任何解析、改写或格式注入（不追加签名、不追加 HTML）
 */
import { Hono } from 'hono';
import { renderMarkdownEmail } from '../../../shared/markdown';
import type { Address, AppEnv, AuthUser, Env } from '../env';
import { currentUser, HttpError } from '../lib/auth';
import { accessibleMailboxes, sendableAddresses, storeBody, type MailboxRow } from '../lib/db';
import { buildMime } from '../lib/mime';
import { sendWhenDue } from '../lib/outbox';
import { sendEmail } from '../lib/sender';
import { findOrCreateThread, refreshThread, touchContacts } from '../lib/threads';
import { domainOf, fileKeySafeMsgId, now, parseAddressList, parseJSON, parseReferences, preview, safeFilename, uid, yearMonth } from '../lib/util';

const compose = new Hono<AppEnv>();

const MAX_TOTAL_ATTACHMENTS = 35 * 1024 * 1024;

export interface ComposeAttachment {
  key: string;
  filename: string;
  mime?: string;
  size?: number;
}

export interface ComposePayload {
  draftId?: string;
  from: string;
  to: unknown;
  cc?: unknown;
  bcc?: unknown;
  subject?: string;
  mode: 'markdown' | 'plain';
  body: string;
  attachments?: ComposeAttachment[];
  replyToMessageId?: string | null;
  forwardOfMessageId?: string | null;
}

/** 校验附件 Key 是否属于当前用户可访问的范围 */
async function canUseKey(env: Env, user: AuthUser, key: string): Promise<boolean> {
  if (key.includes('..')) return false;
  if (key.startsWith(`uploads/${user.id}/`) || key.startsWith(`drive/${user.id}/`)) return true;
  // 以附件形式转发：原始 .eml
  if (key.startsWith('emails/')) {
    const row = await env.DB.prepare('SELECT mailbox_id FROM messages WHERE raw_r2_key = ?').bind(key).first<{ mailbox_id: string }>();
    if (!row) return false;
    const boxes = await accessibleMailboxes(env, user);
    return boxes.some((b) => b.id === row.mailbox_id);
  }
  if (key.startsWith('attachments/')) {
    const row = await env.DB.prepare('SELECT m.mailbox_id FROM attachments a JOIN messages m ON m.id = a.message_id WHERE a.r2_key = ?')
      .bind(key)
      .first<{ mailbox_id: string }>();
    if (!row) return false;
    const boxes = await accessibleMailboxes(env, user);
    return boxes.some((b) => b.id === row.mailbox_id);
  }
  return false;
}

compose.post('/upload', async (c) => {
  const user = currentUser(c);
  const form = await c.req.formData();
  const files = form.getAll('file').filter((f): f is File => typeof f !== 'string');
  if (!files.length) throw new HttpError(400, '请选择文件');
  const out = [];
  for (const f of files) {
    if (f.size > 25 * 1024 * 1024) throw new HttpError(413, `附件「${f.name}」超过 25MB`);
    const filename = safeFilename(f.name);
    const key = `uploads/${user.id}/${uid()}/${filename}`;
    await c.env.BUCKET.put(key, f.stream(), { httpMetadata: { contentType: f.type || 'application/octet-stream' } });
    out.push({ key, filename, mime: f.type || 'application/octet-stream', size: f.size });
  }
  return c.json({ files: out });
});

export async function resolveFrom(env: Env, user: AuthUser, from: string): Promise<{ sender: MailboxRow; storeBox: MailboxRow }> {
  const list = await sendableAddresses(env, user);
  const addr = (from || user.default_from || user.email).toLowerCase();
  const sender = list.find((m) => m.address === addr);
  if (!sender) throw new HttpError(403, `无权使用发件地址：${addr}`);
  const storeBox = sender.alias_of ? list.find((m) => m.id === sender.alias_of) || sender : sender;
  return { sender, storeBox };
}

function buildBodies(mode: 'markdown' | 'plain', body: string): { text: string; html: string | null } {
  if (mode === 'markdown') return { text: body, html: renderMarkdownEmail(body) };
  // 原样发送：完全不改动用户输入
  return { text: body, html: null };
}

compose.post('/send', async (c) => {
  const user = currentUser(c);
  const p = await c.req.json<ComposePayload>();
  const result = await sendComposed(c.env, user, p);
  return c.json(result);
});

export async function sendComposed(env: Env, user: AuthUser, p: ComposePayload) {
  const mode = p.mode === 'markdown' ? 'markdown' : 'plain';
  const body = typeof p.body === 'string' ? p.body : '';
  const to = parseAddressList(p.to);
  const cc = parseAddressList(p.cc);
  const bcc = parseAddressList(p.bcc);
  if (!to.length && !cc.length && !bcc.length) throw new HttpError(400, '请至少填写一个有效收件人');
  if (to.length + cc.length + bcc.length > 50) throw new HttpError(400, '单封邮件收件人不能超过 50 个');
  const subject = (p.subject || '').trim() || '(无主题)';
  const { sender, storeBox } = await resolveFrom(env, user, p.from);
  const fromAddr: Address = { name: sender.display_name || env.DEFAULT_FROM_NAME || 'InboxHQ', address: sender.address };

  // 回复：继承线程与 References
  let threadId: string | null = null;
  let inReplyTo: string | null = null;
  let references: string[] = [];
  if (p.replyToMessageId) {
    const orig = await env.DB.prepare('SELECT thread_id, mailbox_id, message_id_header, references_header FROM messages WHERE id = ?')
      .bind(p.replyToMessageId)
      .first<{ thread_id: string; mailbox_id: string; message_id_header: string | null; references_header: string | null }>();
    const boxes = await accessibleMailboxes(env, user);
    if (orig && boxes.some((b) => b.id === orig.mailbox_id)) {
      inReplyTo = orig.message_id_header;
      references = [...parseReferences(orig.references_header), ...(orig.message_id_header ? [orig.message_id_header] : [])].slice(-20);
      if (orig.mailbox_id === storeBox.id) threadId = orig.thread_id;
    }
  }

  // 附件
  const attachments: { filename: string; contentType: string; content: Uint8Array; srcKey: string }[] = [];
  let total = 0;
  for (const a of p.attachments || []) {
    if (!(await canUseKey(env, user, a.key))) throw new HttpError(403, `无权使用附件：${a.filename}`);
    const obj = await env.BUCKET.get(a.key);
    if (!obj) throw new HttpError(404, `附件不存在：${a.filename}`);
    const content = new Uint8Array(await obj.arrayBuffer());
    total += content.byteLength;
    if (total > MAX_TOTAL_ATTACHMENTS) throw new HttpError(413, '附件总大小超过 35MB');
    attachments.push({
      filename: safeFilename(a.filename || a.key.split('/').pop() || 'file'),
      contentType: a.mime || obj.httpMetadata?.contentType || 'application/octet-stream',
      content,
      srcKey: a.key,
    });
  }

  const { text, html } = buildBodies(mode, body);
  return deliverAndStore(env, user, {
    sender,
    storeBox,
    fromAddr,
    to,
    cc,
    bcc,
    subject,
    text,
    html,
    mode,
    bodySource: body,
    attachments,
    threadId,
    inReplyTo,
    references,
    draftId: p.draftId,
  });
}

export interface DeliverInput {
  sender: MailboxRow;
  storeBox: MailboxRow;
  fromAddr: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  text: string;
  html: string | null;
  mode: 'markdown' | 'plain' | 'html';
  bodySource: string | null;
  attachments: { filename: string; contentType: string; content: Uint8Array; srcKey: string | null }[];
  threadId: string | null;
  inReplyTo: string | null;
  references: string[];
  draftId?: string | null;
  /** 客户端自带的 Message-ID（SMTP 网关），为空则自动生成 */
  messageIdHeader?: string | null;
}

/** 发送并入库（网页写信与 SMTP 网关共用） */
export async function deliverAndStore(env: Env, user: AuthUser, d: DeliverInput) {
  const { sender, storeBox, fromAddr, to, cc, bcc, subject, text, html, mode, attachments, inReplyTo, references } = d;
  let threadId = d.threadId;
  const total = attachments.reduce((n, a) => n + a.content.byteLength, 0);
  const id = uid('msg');
  const messageIdHeader = d.messageIdHeader || `${crypto.randomUUID()}@${domainOf(sender.address)}`;
  const headers: Record<string, string> = { 'X-Entity-Ref-ID': id };
  if (inReplyTo) headers['In-Reply-To'] = `<${inReplyTo}>`;
  if (references.length) headers['References'] = references.map((r) => `<${r}>`).join(' ');

  const result = await sendEmail(env, { from: fromAddr, to, cc, bcc, subject, text, html, headers, attachments });

  const ts = now();
  // 发信成功后，归档原文、复制附件、找线程、存正文互不依赖，并发执行
  let rawKey: string | null = null;
  let size = text.length + (html?.length || 0) + total;
  const writes: Promise<unknown>[] = [];
  if ((env.ARCHIVE_SENT_TO_R2 || 'true') !== 'false') {
    const mime = buildMime({ from: fromAddr, to, cc, subject, messageId: messageIdHeader, inReplyTo, references, text, html, attachments });
    const { year, month } = yearMonth(ts);
    rawKey = `emails/${year}/${month}/${fileKeySafeMsgId(messageIdHeader)}-${id}.eml`;
    writes.push(env.BUCKET.put(rawKey, mime, { httpMetadata: { contentType: 'message/rfc822' } }));
    size = mime.length;
  }

  // 附件复制到 attachments/{message_id}/{filename}
  const attRows = [];
  const used = new Set<string>();
  for (const a of attachments) {
    let name = a.filename;
    if (used.has(name)) name = `${used.size + 1}-${name}`;
    used.add(name);
    const key = `attachments/${id}/${name}`;
    writes.push(
      env.BUCKET.put(key, a.content, { httpMetadata: { contentType: a.contentType } }).then(() =>
        a.srcKey?.startsWith(`uploads/${user.id}/`) ? env.BUCKET.delete(a.srcKey) : undefined,
      ),
    );
    attRows.push({ id: uid('att'), name, mime: a.contentType, size: a.content.byteLength, key });
  }

  const [tid, stored] = await Promise.all([
    threadId ? Promise.resolve(threadId) : findOrCreateThread(env, { mailboxId: storeBox.id, subject, inReplyTo, references, ts }),
    storeBody(env, id, text, html),
    ...writes,
  ]);
  threadId = tid as string;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages (id, thread_id, mailbox_id, user_id, message_id_header, in_reply_to, references_header, direction, status,
        from_address, from_name, to_addrs, cc_addrs, bcc_addrs, subject, text_preview, body_text, body_html, body_r2_key, body_mode, body_source,
        raw_r2_key, size, is_read, has_attachments, provider_id, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'outbound', 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      threadId,
      storeBox.id,
      user.id,
      messageIdHeader,
      inReplyTo,
      references.join(' ') || null,
      fromAddr.address,
      fromAddr.name,
      JSON.stringify(to),
      JSON.stringify(cc),
      JSON.stringify(bcc),
      subject,
      preview(text),
      stored.body_text,
      stored.body_html,
      stored.body_r2_key,
      mode,
      d.bodySource,
      rawKey,
      size,
      attRows.length ? 1 : 0,
      result.providerId,
      ts,
      ts,
      ts,
    ),
    ...attRows.map((a) =>
      env.DB.prepare('INSERT INTO attachments (id, message_id, filename, mime_type, size, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
        a.id,
        id,
        a.name,
        a.mime,
        a.size,
        a.key,
        ts,
      ),
    ),
    env.DB.prepare('UPDATE threads SET is_trashed = 0 WHERE id = ?').bind(threadId),
  ]);
  await refreshThread(env, threadId);
  await touchContacts(env, user.id, [...to, ...cc, ...bcc], [sender.address], true);

  if (d.draftId) {
    await env.DB.prepare(`DELETE FROM messages WHERE id = ? AND user_id = ? AND status = 'draft'`).bind(d.draftId, user.id).run();
  }
  return { ok: true, id, threadId, provider: result.provider, providerId: result.providerId, mode };
}

// ---------------- 草稿 ----------------

compose.get('/drafts', async (c) => {
  const user = currentUser(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, subject, text_preview, from_address, to_addrs, body_mode, updated_at, send_at, send_error FROM messages WHERE user_id = ? AND status = 'draft' ORDER BY updated_at DESC LIMIT 200`,
  )
    .bind(user.id)
    .all<Record<string, unknown>>();
  return c.json({ drafts: results.map((d) => ({ ...d, to: parseJSON(d.to_addrs as string, []) })) });
});

compose.get('/drafts/:id', async (c) => {
  const user = currentUser(c);
  const d = await c.env.DB.prepare(`SELECT * FROM messages WHERE id = ? AND user_id = ? AND status = 'draft'`)
    .bind(c.req.param('id'), user.id)
    .first<Record<string, unknown>>();
  if (!d) throw new HttpError(404, '草稿不存在');
  const meta = parseJSON<Record<string, unknown>>(d.draft_meta as string, {});
  return c.json({
    draft: {
      id: d.id,
      from: d.from_address,
      to: parseJSON(d.to_addrs as string, []),
      cc: parseJSON(d.cc_addrs as string, []),
      bcc: parseJSON(d.bcc_addrs as string, []),
      subject: d.subject,
      mode: d.body_mode === 'markdown' ? 'markdown' : 'plain',
      body: d.body_source ?? '',
      attachments: meta.attachments || [],
      replyToMessageId: meta.replyToMessageId || null,
      updated_at: d.updated_at,
    },
  });
});

compose.post('/drafts', async (c) => {
  const user = currentUser(c);
  const p = await c.req.json<ComposePayload>();
  return c.json({ ok: true, ...(await saveDraft(c.env, user, p)) });
});

/** 保存草稿（新建或更新），返回草稿 ID */
async function saveDraft(env: Env, user: AuthUser, p: ComposePayload): Promise<{ id: string; updated_at: number }> {
  const { sender, storeBox } = await resolveFrom(env, user, p.from);
  const mode = p.mode === 'markdown' ? 'markdown' : 'plain';
  const ts = now();
  const meta = JSON.stringify({ attachments: p.attachments || [], replyToMessageId: p.replyToMessageId || null });
  const fields = [
    storeBox.id,
    sender.address,
    sender.display_name,
    JSON.stringify(parseAddressList(p.to)),
    JSON.stringify(parseAddressList(p.cc)),
    JSON.stringify(parseAddressList(p.bcc)),
    p.subject || '',
    preview(p.body || ''),
    mode,
    p.body || '',
    meta,
    ts,
  ];
  if (p.draftId) {
    const r = await env.DB.prepare(
      `UPDATE messages SET mailbox_id = ?, from_address = ?, from_name = ?, to_addrs = ?, cc_addrs = ?, bcc_addrs = ?, subject = ?, text_preview = ?,
        body_mode = ?, body_source = ?, draft_meta = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'draft'`,
    )
      .bind(...fields, p.draftId, user.id)
      .run();
    if (r.meta.changes) return { id: p.draftId, updated_at: ts };
  }
  const id = uid('msg');
  await env.DB.prepare(
    `INSERT INTO messages (mailbox_id, from_address, from_name, to_addrs, cc_addrs, bcc_addrs, subject, text_preview, body_mode, body_source, draft_meta, updated_at,
      id, user_id, direction, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'outbound', 'draft', ?)`,
  )
    .bind(...fields, id, user.id, ts)
    .run();
  return { id, updated_at: ts };
}

// ---------------- 定时发送 / 撤销发送 ----------------

const MAX_SCHEDULE_MS = 30 * 24 * 3600_000;

/** 存为待发草稿，到 sendAt 时发出。撤销窗口（几秒内）由 waitUntil 准时发，cron 每分钟兜底 */
compose.post('/schedule', async (c) => {
  const user = currentUser(c);
  const p = await c.req.json<ComposePayload & { sendAt: number }>();
  const sendAt = Math.round(Number(p.sendAt));
  const ts = now();
  if (!Number.isFinite(sendAt) || sendAt < ts - 60_000 || sendAt > ts + MAX_SCHEDULE_MS) throw new HttpError(400, '发送时间需要在未来 30 天内');
  const n = parseAddressList(p.to).length + parseAddressList(p.cc).length + parseAddressList(p.bcc).length;
  if (!n) throw new HttpError(400, '请至少填写一个有效收件人');
  if (n > 50) throw new HttpError(400, '单封邮件收件人不能超过 50 个');
  const { id } = await saveDraft(c.env, user, p);
  await c.env.DB.prepare(`UPDATE messages SET send_at = ?, send_error = NULL WHERE id = ? AND user_id = ? AND status = 'draft'`).bind(Math.max(sendAt, ts), id, user.id).run();
  if (sendAt - ts < 25_000) c.executionCtx.waitUntil(sendWhenDue(c.env, id, sendAt).catch((e) => console.error('undo-window send failed', e)));
  return c.json({ ok: true, id, sendAt });
});

/** 取消定时 / 撤销发送：退回普通草稿 */
compose.post('/schedule/:id/cancel', async (c) => {
  const user = currentUser(c);
  const r = await c.env.DB.prepare(`UPDATE messages SET send_at = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'draft' AND send_at > 0`)
    .bind(now(), c.req.param('id'), user.id)
    .run();
  if (!r.meta.changes) throw new HttpError(409, '邮件已发出或不在待发送状态');
  return c.json({ ok: true });
});

compose.delete('/drafts/:id', async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare(`DELETE FROM messages WHERE id = ? AND user_id = ? AND status = 'draft'`).bind(c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

export default compose;
