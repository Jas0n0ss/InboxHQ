import type { AuthUser, Env } from '../env';
import { hashPassword } from './crypto';
import { domainOf, htmlToText, now, uid } from './util';

let bootstrapped = false;

/**
 * 首次请求时自动初始化：
 *  - 写入 MAIL_DOMAINS 中的域名
 *  - users 表为空时，使用 ADMIN_EMAIL / ADMIN_PASSWORD 创建管理员并分配邮箱
 * 这不是公开注册：只在系统没有任何用户时运行一次，且凭据来自部署者的环境变量。
 */
export async function ensureBootstrap(env: Env): Promise<void> {
  if (bootstrapped) return;
  const ts = now();
  const domains = (env.MAIL_DOMAINS || 'msfts.org')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  for (const d of domains) {
    await env.DB.prepare('INSERT OR IGNORE INTO domains (id, name, created_at) VALUES (?, ?, ?)').bind(uid('dom'), d, ts).run();
  }

  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>();
  if ((row?.n ?? 0) === 0 && env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    await createUserWithMailbox(env, {
      email: env.ADMIN_EMAIL,
      password: env.ADMIN_PASSWORD,
      name: 'Administrator',
      role: 'admin',
      displayName: env.DEFAULT_FROM_NAME || env.APP_NAME || 'InboxHQ',
    });
  }
  bootstrapped = true;
}

export async function createUserWithMailbox(
  env: Env,
  input: { email: string; password: string; name: string; role: 'admin' | 'member'; displayName?: string; createMailbox?: boolean },
): Promise<string> {
  const ts = now();
  const userId = uid('usr');
  const email = input.email.trim().toLowerCase();
  const hash = await hashPassword(input.password);
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, password_hash, role, default_from, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(userId, email, input.name, hash, input.role, email, ts, ts)
    .run();

  if (input.createMailbox !== false) {
    const domain = domainOf(email);
    let dom = await env.DB.prepare('SELECT id FROM domains WHERE name = ?').bind(domain).first<{ id: string }>();
    if (!dom) {
      const id = uid('dom');
      await env.DB.prepare('INSERT INTO domains (id, name, created_at) VALUES (?, ?, ?)').bind(id, domain, ts).run();
      dom = { id };
    }
    const existing = await env.DB.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(email).first<{ id: string }>();
    if (existing) {
      await env.DB.prepare('UPDATE mailboxes SET user_id = ? WHERE id = ?').bind(userId, existing.id).run();
    } else {
      await env.DB.prepare(
        'INSERT INTO mailboxes (id, address, domain_id, display_name, user_id, is_shared, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
      )
        .bind(uid('mbx'), email, dom.id, input.displayName || input.name, userId, ts)
        .run();
    }
  }
  return userId;
}

export interface MailboxRow {
  id: string;
  address: string;
  domain_id: string;
  display_name: string;
  user_id: string | null;
  is_shared: number;
  alias_of: string | null;
}

/** 当前用户可访问（可读、可发信）的邮箱（不含别名） */
export async function accessibleMailboxes(env: Env, user: AuthUser): Promise<MailboxRow[]> {
  const sql =
    user.role === 'admin'
      ? 'SELECT * FROM mailboxes WHERE alias_of IS NULL ORDER BY address'
      : 'SELECT * FROM mailboxes WHERE alias_of IS NULL AND (user_id = ? OR is_shared = 1) ORDER BY address';
  const stmt = user.role === 'admin' ? env.DB.prepare(sql) : env.DB.prepare(sql).bind(user.id);
  const { results } = await stmt.all<MailboxRow>();
  return results;
}

/** 可用作发件地址的邮箱（含指向可访问邮箱的别名） */
export async function sendableAddresses(env: Env, user: AuthUser): Promise<MailboxRow[]> {
  const base = await accessibleMailboxes(env, user);
  if (!base.length) return [];
  const ids = base.map((m) => m.id);
  const { results: aliases } = await env.DB.prepare(
    `SELECT * FROM mailboxes WHERE alias_of IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<MailboxRow>();
  return [...base, ...aliases];
}

export async function canAccessMailbox(env: Env, user: AuthUser, mailboxId: string): Promise<boolean> {
  const list = await accessibleMailboxes(env, user);
  return list.some((m) => m.id === mailboxId);
}

export function inClause(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

/** 正文过大时转存 R2，D1 只保留预览 */
export const MAX_INLINE_BODY = 512 * 1024;

export async function storeBody(
  env: Env,
  messageId: string,
  text: string | null,
  html: string | null,
): Promise<{ body_text: string | null; body_html: string | null; body_r2_key: string | null }> {
  const size = (text?.length || 0) + (html?.length || 0);
  if (size <= MAX_INLINE_BODY) return { body_text: text, body_html: html, body_r2_key: null };
  const key = `bodies/${messageId}.json`;
  await env.BUCKET.put(key, JSON.stringify({ text, html }), { httpMetadata: { contentType: 'application/json' } });
  // D1 里留一段纯文本供搜索（正文仍以 R2 为准，loadBody 优先读 R2）
  return { body_text: searchExcerpt(text, html), body_html: null, body_r2_key: key };
}

/** 存在 R2 的大正文在 D1 保留的搜索文本长度 */
export const SEARCH_EXCERPT = 64 * 1024;

export function searchExcerpt(text: string | null, html: string | null): string {
  return (text || (html ? htmlToText(html) : '')).replace(/\s+/g, ' ').slice(0, SEARCH_EXCERPT);
}

/** 定时任务：给以前转存 R2、D1 里没有搜索文本的邮件补上 */
export async function backfillSearchText(env: Env, limit = 200): Promise<number> {
  const { results } = await env.DB.prepare('SELECT id, body_r2_key FROM messages WHERE body_r2_key IS NOT NULL AND body_text IS NULL LIMIT ?')
    .bind(limit)
    .all<{ id: string; body_r2_key: string }>();
  for (const m of results) {
    const obj = await env.BUCKET.get(m.body_r2_key);
    const data = obj ? ((await obj.json()) as { text: string | null; html: string | null }) : { text: null, html: null };
    await env.DB.prepare('UPDATE messages SET body_text = ? WHERE id = ?').bind(searchExcerpt(data.text, data.html), m.id).run();
  }
  return results.length;
}

export async function loadBody(env: Env, row: { body_text: string | null; body_html: string | null; body_r2_key: string | null }) {
  if (!row.body_r2_key) return { text: row.body_text, html: row.body_html };
  const obj = await env.BUCKET.get(row.body_r2_key);
  if (!obj) return { text: row.body_text, html: row.body_html };
  const data = (await obj.json()) as { text: string | null; html: string | null };
  return data;
}

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(key, value, now())
    .run();
}
