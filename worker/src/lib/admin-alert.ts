/**
 * 管理员告警邮件：统一使用 alert@<主域名> 发件，首次使用时自动创建账号与邮箱。
 * 服务监控与 AI 渠道故障通知共用。
 */
import type { Address, Env } from '../env';
import { sendEmail } from './sender';
import { now, uid } from './util';

/** 主邮件域名；数据库里没有时按 MAIL_DOMAINS 自动补一条，保证 alert@ 地址可用 */
export async function primaryDomain(env: Env): Promise<{ id: string; name: string } | null> {
  const existing = await env.DB.prepare('SELECT id, name FROM domains WHERE is_active = 1 ORDER BY created_at LIMIT 1').first<{ id: string; name: string }>();
  if (existing) return existing;

  const name = (env.MAIL_DOMAINS || '').split(',')[0]?.trim().toLowerCase();
  if (!name) return null;
  const id = uid('dom');
  await env.DB.prepare('INSERT OR IGNORE INTO domains (id, name, is_active, signature_html, created_at) VALUES (?, ?, 1, ?, ?)')
    .bind(id, name, '', now())
    .run();
  return env.DB.prepare('SELECT id, name FROM domains WHERE name = ?').bind(name).first<{ id: string; name: string }>();
}

export async function adminRecipient(env: Env): Promise<string | null> {
  const configured = (env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (configured) return configured;
  const row = await env.DB.prepare("SELECT email FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY created_at LIMIT 1").first<{ email: string }>();
  return row?.email ?? null;
}

/** 自动创建 alert@ 发件账号与邮箱；账号不可登录（is_active=0，密码哈希为占位符） */
export async function ensureAlertSender(env: Env, domain: { id: string; name: string }): Promise<Address> {
  const address = `alert@${domain.name}`;
  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(address).first<{ id: string }>();
  let userId = user?.id ?? null;
  if (!userId) {
    const t = now();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, password_hash, role, is_active, token_version, created_at, updated_at)
       VALUES (?, ?, ?, '!', 'member', 0, 0, ?, ?)`,
    )
      .bind(uid('usr'), address, `${env.APP_NAME || 'InboxHQ'} 监控`, t, t)
      .run();
    userId = (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(address).first<{ id: string }>())?.id ?? null;
  }
  const mailbox = await env.DB.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(address).first<{ id: string }>();
  if (!mailbox) {
    await env.DB.prepare('INSERT OR IGNORE INTO mailboxes (id, address, domain_id, display_name, user_id, is_shared, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .bind(uid('mbx'), address, domain.id, `${env.APP_NAME || 'InboxHQ'} 监控`, userId, now())
      .run();
  }
  return { name: `${env.APP_NAME || 'InboxHQ'} 监控`, address };
}

/** 通用管理员告警；返回是否真正交给发信渠道 */
export async function sendAdminAlert(
  env: Env,
  mail: { subject: string; text: string; html: string; tag: string; template: string },
): Promise<boolean> {
  const domain = await primaryDomain(env);
  if (!domain) return false;
  const to = await adminRecipient(env);
  if (!to) return false;
  const from = await ensureAlertSender(env, domain);
  await sendEmail(env, {
    from,
    to: [{ name: '', address: to }],
    cc: [],
    bcc: [],
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-InboxHQ-Alert': mail.tag,
      'X-InboxHQ-Template': mail.template,
      'X-Entity-Ref-ID': crypto.randomUUID(),
    },
    attachments: [],
  });
  return true;
}
