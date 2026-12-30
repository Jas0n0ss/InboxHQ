/**
 * IMAP / SMTP 网关专用接口：/api/sync/*
 *
 * 网关（gateway/）把 IMAP、SMTP 命令翻译成这里的 HTTP 调用。客户端用「邮箱地址 + API Key」登录，
 * 网关以 X-API-Key 调用本接口，所以权限与网页版完全一致。
 *
 * 文件夹映射：InboxHQ 的文件夹由线程标记决定，IMAP 的文件夹是邮件视图：
 *   INBOX   收到的邮件（未归档、未删除、非垃圾）
 *   Sent    已发送
 *   Drafts  草稿
 *   Archive 归档线程中的邮件
 *   Junk    垃圾邮件
 *   Trash   垃圾箱
 * 移动一封邮件会移动它所在的整个线程。
 */
import { Hono } from 'hono';
import PostalMime, { type Address as PMAddress } from 'postal-mime';
import { renderMarkdownEmail } from '../../../shared/markdown';
import type { Address, AppEnv, AuthUser, Env } from '../env';
import { currentUser, HttpError } from '../lib/auth';
import { accessibleMailboxes, inClause, loadBody, storeBody, type MailboxRow } from '../lib/db';
import { buildMime } from '../lib/mime';
import { HEALTH_KEY } from '../lib/health';
import { findOrCreateThread, refreshThread } from '../lib/threads';
import { htmlToText, now, parseJSON, preview, safeFilename, stripMsgId, uid } from '../lib/util';
import { clientHost, mobileconfig, PORTS } from './autoconfig';
import { deliverAndStore, resolveFrom } from './compose';
import { applyAction, deleteThreadPermanently } from './threads';

const sync = new Hono<AppEnv>();

export const FOLDERS = ['INBOX', 'Sent', 'Drafts', 'Archive', 'Junk', 'Trash'] as const;
type Folder = (typeof FOLDERS)[number];

const SPECIAL_USE: Record<Folder, string | null> = {
  INBOX: null,
  Sent: '\\Sent',
  Drafts: '\\Drafts',
  Archive: '\\Archive',
  Junk: '\\Junk',
  Trash: '\\Trash',
};

/** 每个文件夹的筛选条件（m = messages，t = threads；草稿没有线程，用 LEFT JOIN） */
const WHERE: Record<Folder, string> = {
  INBOX: `m.direction = 'inbound' AND t.is_archived = 0 AND t.is_trashed = 0 AND t.ai_is_spam = 0`,
  Sent: `m.direction = 'outbound' AND m.status = 'sent' AND t.is_trashed = 0`,
  Drafts: `m.status = 'draft' AND m.user_id = ?`,
  Archive: `m.status IN ('received', 'sent') AND t.is_archived = 1 AND t.is_trashed = 0 AND t.ai_is_spam = 0`,
  Junk: `m.status = 'received' AND t.ai_is_spam = 1 AND t.is_trashed = 0`,
  Trash: `m.status IN ('received', 'sent') AND t.is_trashed = 1`,
};

function asFolder(name: string): Folder {
  const f = FOLDERS.find((x) => x.toLowerCase() === name.toLowerCase());
  if (!f) throw new HttpError(404, `文件夹不存在：${name}`);
  return f;
}

/** IMAP 只同步登录地址对应的邮箱（与网页侧边栏一致）；找不到时退回全部可访问邮箱 */
// 邮箱列表很少变化，isolate 内缓存 30 秒，省掉每个请求的一次查询
const boxCache = new Map<string, { boxes: MailboxRow[]; exp: number }>();

async function syncBoxes(env: Env, user: AuthUser): Promise<MailboxRow[]> {
  const key = `${user.id}:${user.email}`;
  const hit = boxCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.boxes;
  const all = await accessibleMailboxes(env, user);
  const own = all.filter((b) => b.address.toLowerCase() === user.email.toLowerCase());
  const boxes = own.length ? own : all;
  if (boxCache.size > 200) boxCache.clear();
  boxCache.set(key, { boxes, exp: Date.now() + 30_000 });
  return boxes;
}

/** 当前用户可同步的全部邮件（含自己的草稿）的 WHERE 条件 */
function scopeWhere(boxes: MailboxRow[]) {
  return `(m.mailbox_id IN (${inClause(boxes.length)}) AND (m.status <> 'draft' OR m.user_id = ?))`;
}

async function folderQuery(env: Env, user: AuthUser, folder: Folder, select: string, extra = '', extraBinds: unknown[] = []) {
  const boxes = await syncBoxes(env, user);
  if (!boxes.length) return [];
  const binds: unknown[] = [...boxes.map((b) => b.id)];
  if (folder === 'Drafts') binds.push(user.id);
  const sql = `SELECT ${select} FROM messages m LEFT JOIN threads t ON t.id = m.thread_id
    WHERE m.mailbox_id IN (${inClause(boxes.length)}) AND ${WHERE[folder]} ${extra}`;
  const { results } = await env.DB.prepare(sql)
    .bind(...binds, ...extraBinds)
    .all<Record<string, unknown>>();
  return results;
}

/** 校验邮件属于当前用户可同步的邮箱 */
async function ownedMessages(env: Env, user: AuthUser, ids: string[]) {
  if (!ids.length) return [];
  const boxes = await syncBoxes(env, user);
  const { results } = await env.DB.prepare(
    `SELECT id, thread_id, status, user_id, mailbox_id FROM messages WHERE id IN (${inClause(ids.length)})`,
  )
    .bind(...ids)
    .all<{ id: string; thread_id: string | null; status: string; user_id: string | null; mailbox_id: string }>();
  const ok = new Set(boxes.map((b) => b.id));
  return results.filter((m) => ok.has(m.mailbox_id) && (m.status !== 'draft' || m.user_id === user.id));
}

// ---------------- 文件夹 ----------------

sync.get('/folders', async (c) => {
  const user = currentUser(c);
  const boxes = await syncBoxes(c.env, user);
  // 一次查询算出全部文件夹的总数和未读数
  const cols = FOLDERS.map((f, i) => {
    const cond = WHERE[f].replace('m.user_id = ?', 'm.user_id = ?1');
    return `SUM(CASE WHEN ${cond} THEN 1 ELSE 0 END) AS t${i}, SUM(CASE WHEN ${cond} AND m.is_read = 0 THEN 1 ELSE 0 END) AS u${i}`;
  });
  let r: Record<string, number> | null = null;
  if (boxes.length) {
    const ph = boxes.map((_, i) => `?${i + 2}`).join(',');
    r = await c.env.DB.prepare(
      `SELECT ${cols.join(', ')}, (SELECT COALESCE(MAX(uid), 0) FROM messages) AS mx
       FROM messages m LEFT JOIN threads t ON t.id = m.thread_id
       WHERE m.mailbox_id IN (${ph}) AND (m.status <> 'draft' OR m.user_id = ?1)`,
    )
      .bind(user.id, ...boxes.map((b) => b.id))
      .first<Record<string, number>>();
  }
  const maxUid = Number(r?.mx || 0);
  const out = FOLDERS.map((f, i) => ({
    name: f,
    specialUse: SPECIAL_USE[f],
    total: Number(r?.[`t${i}`] || 0),
    unseen: f === 'Sent' || f === 'Drafts' ? 0 : Number(r?.[`u${i}`] || 0),
    uidNext: maxUid + 1,
    uidValidity: 1,
  }));
  return c.json({ folders: out, email: user.email });
});

/**
 * 变化标记：任何新邮件、移动、删除、已读、星标都会改变返回的 state。
 * 网关在 IDLE 时每几秒调用一次，只有变化时才重新拉取邮件列表。
 */
sync.get('/state', async (c) => {
  const user = currentUser(c);
  const boxes = await syncBoxes(c.env, user);
  if (!boxes.length) return c.json({ state: 'empty' });
  const r = await c.env.DB.prepare(
    `SELECT COALESCE(MAX(m.uid), 0) AS mx, COUNT(*) AS n, COALESCE(SUM(m.is_read), 0) AS rd,
            COALESCE(SUM(t.is_starred), 0) AS st, COALESCE(MAX(m.updated_at), 0) AS up
     FROM messages m LEFT JOIN threads t ON t.id = m.thread_id WHERE ${scopeWhere(boxes)}`,
  )
    .bind(...boxes.map((b) => b.id), user.id)
    .first<Record<string, number>>();
  return c.json({ state: `${r?.mx}.${r?.n}.${r?.rd}.${r?.st}.${r?.up}` });
});

/** 文件夹内全部邮件的 UID、标记、大小、时间（按 UID 升序） */
sync.get('/folders/:folder/messages', async (c) => {
  const user = currentUser(c);
  const folder = asFolder(c.req.param('folder'));
  const rows = await folderQuery(
    c.env,
    user,
    folder,
    `m.id, m.uid, m.is_read, m.size, m.status, m.direction, COALESCE(m.received_at, m.sent_at, m.created_at) AS ts, t.is_starred`,
    'ORDER BY m.uid ASC',
  );
  return c.json({
    messages: rows.map((r) => ({
      id: r.id,
      uid: r.uid,
      seen: folder === 'Drafts' || r.direction === 'outbound' ? true : !!r.is_read,
      flagged: !!r.is_starred,
      draft: r.status === 'draft',
      size: Number(r.size || 0),
      date: Number(r.ts || 0),
    })),
  });
});

// ---------------- 邮件原文 ----------------

/** 生成一封邮件的 RFC 822 原文：有存档的 .eml 直接读 R2，没有（草稿 / 关闭了发件归档）就用正文和附件重新生成 */
async function rawOf(env: Env, user: AuthUser, row: Record<string, unknown>): Promise<Uint8Array> {
  if (row.raw_r2_key) {
    const obj = await env.BUCKET.get(row.raw_r2_key as string);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
  }
  const body = await loadBody(env, row as { body_text: string | null; body_html: string | null; body_r2_key: string | null });
  let text = body.text || '';
  let html = body.html;
  if (row.status === 'draft') {
    text = (row.body_source as string) || '';
    html = row.body_mode === 'markdown' ? renderMarkdownEmail(text) : null;
  }
  const { results: atts } = await env.DB.prepare('SELECT filename, mime_type, r2_key FROM attachments WHERE message_id = ?')
    .bind(row.id)
    .all<{ filename: string; mime_type: string; r2_key: string }>();
  const attachments = (
    await Promise.all(
      atts.map(async (a) => {
        const obj = await env.BUCKET.get(a.r2_key);
        return obj ? { filename: a.filename, contentType: a.mime_type, content: new Uint8Array(await obj.arrayBuffer()) } : null;
      }),
    )
  ).filter((x): x is NonNullable<typeof x> => !!x);
  const mime = buildMime({
    from: { name: (row.from_name as string) || '', address: (row.from_address as string) || user.email },
    to: parseJSON<Address[]>(row.to_addrs as string, []),
    cc: parseJSON<Address[]>(row.cc_addrs as string, []),
    subject: (row.subject as string) || '',
    messageId: (row.message_id_header as string) || `${row.id}@inboxhq`,
    inReplyTo: (row.in_reply_to as string) || null,
    references: ((row.references_header as string) || '').split(/\s+/).filter(Boolean),
    date: new Date(Number(row.received_at || row.sent_at || row.updated_at || row.created_at)),
    text,
    html,
    attachments,
  });
  return new TextEncoder().encode(mime);
}

/** 读取多封邮件的完整行，同时校验归属 */
async function ownedRows(env: Env, user: AuthUser, ids: string[]) {
  if (!ids.length) return [];
  const boxes = await syncBoxes(env, user);
  if (!boxes.length) return [];
  const { results } = await env.DB.prepare(`SELECT m.* FROM messages m WHERE m.id IN (${inClause(ids.length)}) AND ${scopeWhere(boxes)}`)
    .bind(...ids, ...boxes.map((b) => b.id), user.id)
    .all<Record<string, unknown>>();
  return results;
}

sync.get('/messages/:id/raw', async (c) => {
  const user = currentUser(c);
  const [row] = await ownedRows(c.env, user, [c.req.param('id')]);
  if (!row) throw new HttpError(404, '邮件不存在');
  return new Response(await rawOf(c.env, user, row), { headers: { 'Content-Type': 'message/rfc822' } });
});

/**
 * 批量取原文：POST {ids}，最多 50 封。响应是连续的帧：
 *   "<id> <字节数>\n" + 原文字节
 * 找不到或无权访问的邮件不出现在响应里。
 */
sync.post('/messages/raw', async (c) => {
  const user = currentUser(c);
  const { ids } = await c.req.json<{ ids: string[] }>();
  const list = [...new Set((ids || []).map(String))].slice(0, 50);
  const rows = await ownedRows(c.env, user, list);
  const raws = await Promise.all(rows.map((r) => rawOf(c.env, user, r)));
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  rows.forEach((r, i) => {
    parts.push(enc.encode(`${r.id} ${raws[i].byteLength}\n`), raws[i]);
  });
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return new Response(out, { headers: { 'Content-Type': 'application/octet-stream' } });
});

// ---------------- 标记、移动、删除 ----------------

sync.post('/flags', async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ ids: string[]; seen?: boolean; flagged?: boolean }>();
  const msgs = await ownedMessages(c.env, user, body.ids || []);
  const ids = msgs.map((m) => m.id);
  const threadIds = [...new Set(msgs.map((m) => m.thread_id).filter((t): t is string => !!t))];
  if (typeof body.seen === 'boolean' && ids.length) {
    await c.env.DB.prepare(`UPDATE messages SET is_read = ? WHERE id IN (${inClause(ids.length)}) AND direction = 'inbound'`)
      .bind(body.seen ? 1 : 0, ...ids)
      .run();
    for (const t of threadIds) await refreshThread(c.env, t);
  }
  if (typeof body.flagged === 'boolean' && threadIds.length) await applyAction(c.env, threadIds, body.flagged ? 'star' : 'unstar');
  return c.json({ ok: true, count: ids.length });
});

/** 把邮件（所在线程）移到目标文件夹 */
async function moveTo(env: Env, threadIds: string[], dest: Folder) {
  if (!threadIds.length) return;
  const ph = inClause(threadIds.length);
  switch (dest) {
    case 'INBOX':
      return applyAction(env, threadIds, 'notspam');
    case 'Archive':
      await env.DB.prepare(`UPDATE threads SET is_archived = 1, is_trashed = 0, ai_is_spam = 0 WHERE id IN (${ph})`).bind(...threadIds).run();
      return;
    case 'Junk':
      await env.DB.prepare(`UPDATE threads SET is_trashed = 0 WHERE id IN (${ph})`).bind(...threadIds).run();
      return applyAction(env, threadIds, 'spam');
    case 'Trash':
      return applyAction(env, threadIds, 'trash');
    default:
      throw new HttpError(400, `不能移动到「${dest}」`);
  }
}

sync.post('/move', async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ ids: string[]; folder: string }>();
  const dest = asFolder(body.folder);
  const msgs = await ownedMessages(c.env, user, body.ids || []);
  await moveTo(c.env, [...new Set(msgs.map((m) => m.thread_id).filter((t): t is string => !!t))], dest);
  return c.json({ ok: true });
});

/**
 * EXPUNGE：客户端删除邮件
 *  - 草稿：直接删除
 *  - 垃圾箱里的邮件：彻底删除所在线程
 *  - 其他文件夹：移到垃圾箱
 */
sync.post('/expunge', async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ ids: string[]; folder: string }>();
  const folder = asFolder(body.folder);
  const msgs = await ownedMessages(c.env, user, body.ids || []);
  const drafts = msgs.filter((m) => m.status === 'draft').map((m) => m.id);
  if (drafts.length) {
    await c.env.DB.prepare(`DELETE FROM messages WHERE id IN (${inClause(drafts.length)}) AND status = 'draft' AND user_id = ?`)
      .bind(...drafts, user.id)
      .run();
  }
  const threadIds = [...new Set(msgs.filter((m) => m.status !== 'draft').map((m) => m.thread_id).filter((t): t is string => !!t))];
  if (folder === 'Trash') {
    for (const t of threadIds) await deleteThreadPermanently(c.env, t);
  } else {
    await moveTo(c.env, threadIds, 'Trash');
  }
  return c.json({ ok: true });
});

// ---------------- 解析客户端上传的 MIME ----------------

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

function decodeRaw(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function parseRaw(raw: Uint8Array) {
  const p = await PostalMime.parse(raw);
  return {
    from: flatten(p.from)[0] || null,
    to: flatten(p.to),
    cc: flatten(p.cc),
    bcc: flatten(p.bcc),
    subject: p.subject || '',
    messageId: stripMsgId(p.messageId),
    inReplyTo: stripMsgId(p.inReplyTo),
    references: (p.references || '').split(/\s+/).map((r) => stripMsgId(r)).filter((r): r is string => !!r),
    text: p.text || '',
    html: p.html || null,
    date: p.date ? Date.parse(p.date) || now() : now(),
    attachments: (p.attachments || []).map((a) => {
      const content = typeof a.content === 'string' ? new TextEncoder().encode(a.content) : new Uint8Array(a.content);
      return {
        filename: safeFilename(a.filename || 'attachment'),
        contentType: a.mimeType || 'application/octet-stream',
        content,
        size: content.byteLength,
        srcKey: null,
        sourceKey: null,
      };
    }),
  };
}

// ---------------- SMTP 提交：发信 ----------------

sync.post('/send', async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ raw: string; mailFrom?: string; rcptTo?: string[] }>();
  const raw = decodeRaw(body.raw || '');
  if (raw.byteLength > 40 * 1024 * 1024) throw new HttpError(413, '邮件超过 40MB');
  const mail = await parseRaw(raw);

  const fromAddress = (mail.from?.address || body.mailFrom || user.email).toLowerCase();
  const { sender, storeBox } = await resolveFrom(c.env, user, fromAddress);

  // 信封收件人里不在 To / Cc 的地址就是密送
  const visible = new Set([...mail.to, ...mail.cc].map((a) => a.address));
  const envelope = (body.rcptTo || []).map((a) => a.toLowerCase());
  const bcc = [...mail.bcc, ...envelope.filter((a) => !visible.has(a)).map((address) => ({ name: '', address }))].filter(
    (a, i, arr) => arr.findIndex((x) => x.address === a.address) === i,
  );
  const to = envelope.length ? mail.to.filter((a) => envelope.includes(a.address)) : mail.to;
  const cc = envelope.length ? mail.cc.filter((a) => envelope.includes(a.address)) : mail.cc;
  if (!to.length && !cc.length && !bcc.length) throw new HttpError(400, '没有有效收件人');
  if (to.length + cc.length + bcc.length > 50) throw new HttpError(400, '单封邮件收件人不能超过 50 个');

  // 回复：沿用原线程
  let threadId: string | null = null;
  if (mail.inReplyTo) {
    const orig = await c.env.DB.prepare('SELECT thread_id FROM messages WHERE message_id_header = ? AND mailbox_id = ?')
      .bind(mail.inReplyTo, storeBox.id)
      .first<{ thread_id: string | null }>();
    threadId = orig?.thread_id || null;
  }

  const r = await deliverAndStore(c.env, user, {
    sender,
    storeBox,
    fromAddr: { name: mail.from?.name || sender.display_name || c.env.DEFAULT_FROM_NAME || 'InboxHQ', address: sender.address },
    to,
    cc,
    bcc,
    subject: mail.subject.trim() || '(无主题)',
    text: mail.text || (mail.html ? htmlToText(mail.html) : ''),
    html: mail.html,
    mode: mail.html ? 'html' : 'plain',
    bodySource: null,
    attachments: mail.attachments,
    threadId,
    inReplyTo: mail.inReplyTo,
    references: mail.references.slice(-20),
    messageIdHeader: mail.messageId,
  });
  return c.json(r);
});

// ---------------- APPEND：客户端保存草稿或副本 ----------------

sync.post('/append', async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ folder: string; raw: string; seen?: boolean }>();
  const folder = asFolder(body.folder);
  const raw = decodeRaw(body.raw || '');
  const mail = await parseRaw(raw);
  const boxes = await syncBoxes(c.env, user);
  if (!boxes.length) throw new HttpError(403, '没有可用的邮箱');
  const ts = now();

  // 已发送：网关发信时已经入库，客户端再存一份副本时按 Message-ID 去重
  if (mail.messageId) {
    const dup = await c.env.DB.prepare(
      `SELECT id, uid FROM messages WHERE message_id_header = ? AND mailbox_id IN (${inClause(boxes.length)})`,
    )
      .bind(mail.messageId, ...boxes.map((b) => b.id))
      .first<{ id: string; uid: number }>();
    if (dup) return c.json({ ok: true, id: dup.id, uid: dup.uid, duplicate: true });
  }

  const id = uid('msg');
  if (folder === 'Drafts') {
    const draftText = mail.text || (mail.html ? htmlToText(mail.html) : '');
    const { sender, storeBox } = await resolveFrom(c.env, user, mail.from?.address || user.email).catch(() => ({ sender: boxes[0], storeBox: boxes[0] }));
    await c.env.DB.prepare(
      `INSERT INTO messages (id, mailbox_id, user_id, message_id_header, direction, status, from_address, from_name, to_addrs, cc_addrs, bcc_addrs,
        subject, text_preview, body_mode, body_source, draft_meta, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'outbound', 'draft', ?, ?, ?, ?, ?, ?, ?, 'plain', ?, ?, ?, ?)`,
    )
      .bind(
        id,
        storeBox.id,
        user.id,
        mail.messageId,
        sender.address,
        sender.display_name,
        JSON.stringify(mail.to),
        JSON.stringify(mail.cc),
        JSON.stringify(mail.bcc),
        mail.subject,
        preview(draftText),
        draftText,
        JSON.stringify({ attachments: [] }),
        ts,
        ts,
      )
      .run();
  } else {
    // 其他文件夹：作为邮件导入（不会发送）
    const box = boxes[0];
    const outbound = folder === 'Sent';
    const rawKey = `emails/imported/${id}.eml`;
    await c.env.BUCKET.put(rawKey, raw, { httpMetadata: { contentType: 'message/rfc822' } });
    const threadId = await findOrCreateThread(c.env, {
      mailboxId: box.id,
      subject: mail.subject,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
      ts: mail.date,
    });
    const stored = await storeBody(c.env, id, mail.text, mail.html);
    await c.env.DB.prepare(
      `INSERT INTO messages (id, thread_id, mailbox_id, user_id, message_id_header, in_reply_to, references_header, direction, status,
        from_address, from_name, to_addrs, cc_addrs, bcc_addrs, subject, text_preview, body_text, body_html, body_r2_key, body_mode,
        raw_r2_key, size, is_read, has_attachments, sent_at, received_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        threadId,
        box.id,
        user.id,
        mail.messageId,
        mail.inReplyTo,
        mail.references.join(' ') || null,
        outbound ? 'outbound' : 'inbound',
        outbound ? 'sent' : 'received',
        mail.from?.address || '',
        mail.from?.name || '',
        JSON.stringify(mail.to),
        JSON.stringify(mail.cc),
        JSON.stringify(mail.bcc),
        mail.subject,
        preview(mail.text),
        stored.body_text,
        stored.body_html,
        stored.body_r2_key,
        mail.html ? 'html' : 'plain',
        rawKey,
        raw.byteLength,
        outbound || body.seen ? 1 : 0,
        outbound ? mail.date : null,
        outbound ? null : mail.date,
        ts,
        ts,
      )
      .run();
    await refreshThread(c.env, threadId);
    if (folder !== 'INBOX' && folder !== 'Sent') await moveTo(c.env, [threadId], folder);
  }
  const row = await c.env.DB.prepare('SELECT uid FROM messages WHERE id = ?').bind(id).first<{ uid: number }>();
  return c.json({ ok: true, id, uid: row?.uid });
});

// ---------------- 客户端配置信息（设置页展示） ----------------

sync.get('/client-config', async (c) => {
  const user = currentUser(c);
  const host = clientHost(c.env);
  // 网关健康状态只给管理员看
  const health =
    host && user.role === 'admin'
      ? parseJSON((await c.env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(HEALTH_KEY).first<{ value: string }>())?.value, null)
      : null;
  return c.json({ enabled: !!host, host, ports: PORTS, username: user.email, health });
});

sync.get('/mobileconfig', (c) => {
  const user = currentUser(c);
  if (!clientHost(c.env)) throw new HttpError(404, 'IMAP / SMTP 网关尚未部署');
  return new Response(mobileconfig(c.env, user.email, user.name), {
    headers: {
      'Content-Type': 'application/x-apple-aspen-config',
      'Content-Disposition': `attachment; filename="inboxhq.mobileconfig"`,
    },
  });
});

export default sync;
