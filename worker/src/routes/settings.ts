/**
 * 系统设置：域名、邮箱/别名、用户（管理员）、签名、AI 渠道、API Key
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { chatWithFallback, envConfig, listModels, isProvider, renderAIFailoverEmail, PROVIDER_DEFAULTS, rowToConfig, type AIConfig } from '../lib/ai';
import { currentUser, encryptionSecret, HttpError, requireAdmin } from '../lib/auth';
import { encryptSecret, generateApiKey, hashPassword, maskKey, sha256Hex } from '../lib/crypto';
import { accessibleMailboxes, createUserWithMailbox, sendableAddresses } from '../lib/db';
import { domainOf, isEmail, now, parseJSON, uid } from '../lib/util';
import { deleteThreadPermanently } from './threads';
import { retryFailedEmail } from '../lib/inbound';
import { ALERT_AFTER, CHECK_INTERVAL_MINUTES, REALERT_HOURS, checkServices, loadServiceSnapshot } from '../lib/health';
import { sendAdminAlert } from '../lib/admin-alert';
import { getIdentityProvider, listIdentityProviders, publicIdentityConfig, readIdentityConfig, writeIdentityConfig } from '../lib/identity';
import { ldapReachable } from '../lib/ldap';
import { discover } from '../lib/oidc';
import { getRegistration, saveRegistration } from '../lib/registration';
import { autoReplyKey, type AutoReply, type RuleAction, type RuleCond } from '../lib/rules';
import { addRule, getJunkSettings, listRules, saveJunkSettings, type JunkSettings } from '../lib/security';

const settings = new Hono<AppEnv>();

// ================= 域名 =================

settings.get('/domains', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT d.*, (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS mailbox_count FROM domains d ORDER BY d.name`,
  ).all<Record<string, unknown>>();
  return c.json({ domains: results.map((d) => ({ ...d, dns_detail: parseJSON(d.dns_detail as string, null) })) });
});

settings.post('/domains', requireAdmin, async (c) => {
  const { name, signature_html } = await c.req.json<{ name: string; signature_html?: string }>();
  const n = (name || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(n)) throw new HttpError(400, '域名格式不正确');
  const id = uid('dom');
  await c.env.DB.prepare('INSERT INTO domains (id, name, signature_html, created_at) VALUES (?, ?, ?, ?)').bind(id, n, signature_html || '', now()).run();
  return c.json({ ok: true, id });
});

settings.patch('/domains/:id', requireAdmin, async (c) => {
  const b = await c.req.json<{ is_active?: boolean; signature_html?: string; catch_all_mailbox_id?: string | null }>();
  await c.env.DB.prepare(
    `UPDATE domains SET is_active = COALESCE(?, is_active), signature_html = COALESCE(?, signature_html),
       catch_all_mailbox_id = CASE WHEN ? THEN ? ELSE catch_all_mailbox_id END WHERE id = ?`,
  )
    .bind(
      b.is_active === undefined ? null : b.is_active ? 1 : 0,
      b.signature_html ?? null,
      b.catch_all_mailbox_id !== undefined ? 1 : 0,
      b.catch_all_mailbox_id || null,
      c.req.param('id'),
    )
    .run();
  return c.json({ ok: true });
});

settings.delete('/domains/:id', requireAdmin, async (c) => {
  const n = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM mailboxes WHERE domain_id = ?').bind(c.req.param('id')).first<{ n: number }>();
  if ((n?.n ?? 0) > 0) throw new HttpError(400, '请先删除该域名下的邮箱');
  await c.env.DB.prepare('DELETE FROM domains WHERE id = ?').bind(c.req.param('id')).run();
  return c.json({ ok: true });
});

async function dnsTxt(name: string, type: 'TXT' | 'MX'): Promise<string[]> {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { accept: 'application/dns-json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { Answer?: { data: string }[] };
  return (data.Answer || []).map((a) => a.data.replace(/^"|"$/g, '').replace(/"\s*"/g, ''));
}

settings.post('/domains/:id/check', requireAdmin, async (c) => {
  const d = await c.env.DB.prepare('SELECT name FROM domains WHERE id = ?').bind(c.req.param('id')).first<{ name: string }>();
  if (!d) throw new HttpError(404, '域名不存在');
  const [mx, txt, dmarc, dkimResend, dkimCf, sendSpf] = await Promise.all([
    dnsTxt(d.name, 'MX'),
    dnsTxt(d.name, 'TXT'),
    dnsTxt(`_dmarc.${d.name}`, 'TXT'),
    dnsTxt(`resend._domainkey.${d.name}`, 'TXT'),
    dnsTxt(`cf2024-1._domainkey.${d.name}`, 'TXT'),
    dnsTxt(`send.${d.name}`, 'TXT'),
  ]);
  const detail = {
    mx,
    spf: [...txt, ...sendSpf].filter((t) => t.startsWith('v=spf1')),
    dkim: [...dkimResend, ...dkimCf].map((t) => `${t.slice(0, 40)}…`),
    dmarc: dmarc.filter((t) => t.startsWith('v=DMARC1')),
  };
  const result = {
    mx: mx.some((m) => /mx\.cloudflare\.net/i.test(m)),
    spf: detail.spf.length > 0,
    dkim: detail.dkim.length > 0,
    dmarc: detail.dmarc.length > 0,
  };
  await c.env.DB.prepare(
    'UPDATE domains SET dns_mx_ok = ?, dns_spf_ok = ?, dns_dkim_ok = ?, dns_dmarc_ok = ?, dns_checked_at = ?, dns_detail = ? WHERE id = ?',
  )
    .bind(+result.mx, +result.spf, +result.dkim, +result.dmarc, now(), JSON.stringify(detail), c.req.param('id'))
    .run();
  return c.json({ result, detail });
});

// ================= 邮箱 / 别名 =================

settings.get('/mailboxes', async (c) => {
  const user = currentUser(c);
  const isAdmin = user.role === 'admin';
  const list = isAdmin
    ? (
        await c.env.DB.prepare(
          `SELECT m.*, u.email AS owner_email, t.address AS alias_target FROM mailboxes m LEFT JOIN users u ON u.id = m.user_id
           LEFT JOIN mailboxes t ON t.id = m.alias_of ORDER BY m.address`,
        ).all()
      ).results
    : await sendableAddresses(c.env, user);
  return c.json({ mailboxes: list });
});

settings.post('/mailboxes', requireAdmin, async (c) => {
  const b = await c.req.json<{ address: string; display_name?: string; user_id?: string | null; is_shared?: boolean; alias_of?: string | null }>();
  const address = (b.address || '').trim().toLowerCase();
  if (!isEmail(address)) throw new HttpError(400, '邮箱地址格式不正确');
  const dom = await c.env.DB.prepare('SELECT id FROM domains WHERE name = ?').bind(domainOf(address)).first<{ id: string }>();
  if (!dom) throw new HttpError(400, `域名 ${domainOf(address)} 尚未添加，请先在「域名」中添加`);
  if (b.alias_of) {
    const target = await c.env.DB.prepare('SELECT alias_of FROM mailboxes WHERE id = ?').bind(b.alias_of).first<{ alias_of: string | null }>();
    if (!target || target.alias_of) throw new HttpError(400, '别名目标必须是真实邮箱');
  }
  const id = uid('mbx');
  await c.env.DB.prepare(
    'INSERT INTO mailboxes (id, address, domain_id, display_name, user_id, is_shared, alias_of, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, address, dom.id, b.display_name || '', b.user_id || null, b.is_shared ? 1 : 0, b.alias_of || null, now())
    .run();
  return c.json({ ok: true, id });
});

settings.patch('/mailboxes/:id', requireAdmin, async (c) => {
  const b = await c.req.json<{ display_name?: string; user_id?: string | null; is_shared?: boolean }>();
  await c.env.DB.prepare(
    `UPDATE mailboxes SET display_name = COALESCE(?, display_name), is_shared = COALESCE(?, is_shared),
       user_id = CASE WHEN ? THEN ? ELSE user_id END WHERE id = ?`,
  )
    .bind(b.display_name ?? null, b.is_shared === undefined ? null : b.is_shared ? 1 : 0, b.user_id !== undefined ? 1 : 0, b.user_id || null, c.req.param('id'))
    .run();
  return c.json({ ok: true });
});

settings.delete('/mailboxes/:id', requireAdmin, async (c) => {
  const id = c.req.param('id');
  const { results } = await c.env.DB.prepare('SELECT id FROM threads WHERE mailbox_id = ?').bind(id).all<{ id: string }>();
  for (const t of results) await deleteThreadPermanently(c.env, t.id);
  await c.env.DB.prepare('DELETE FROM mailboxes WHERE id = ?').bind(id).run();
  return c.json({ ok: true, deletedThreads: results.length });
});

// ================= 收信失败的邮件（管理员） =================

settings.get('/failed-mail', requireAdmin, async (c) => {
  const list = await c.env.BUCKET.list({ prefix: 'failed/', limit: 100, include: ['customMetadata'] });
  return c.json({
    items: list.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded, to: o.customMetadata?.to || '', from: o.customMetadata?.from || '', error: (o.customMetadata?.error || '').split('\n')[0] })),
  });
});

settings.post('/failed-mail/retry', requireAdmin, async (c) => {
  const { key } = await c.req.json<{ key: string }>();
  try {
    await retryFailedEmail(c.env, String(key || ''));
  } catch (e) {
    throw new HttpError(400, `重新导入失败：${(e as Error).message}`);
  }
  return c.json({ ok: true });
});

settings.get('/failed-mail/raw', requireAdmin, async (c) => {
  const key = c.req.query('key') || '';
  if (!key.startsWith('failed/')) throw new HttpError(400, '无效的记录');
  const obj = await c.env.BUCKET.get(key);
  if (!obj) throw new HttpError(404, '记录不存在');
  return new Response(obj.body, { headers: { 'Content-Type': 'message/rfc822', 'Content-Disposition': 'attachment; filename="failed.eml"' } });
});

settings.delete('/failed-mail', requireAdmin, async (c) => {
  const key = c.req.query('key') || '';
  if (!key.startsWith('failed/')) throw new HttpError(400, '无效的记录');
  await c.env.BUCKET.delete(key);
  return c.json({ ok: true });
});

// ================= 用户（管理员） =================

settings.get('/registration', requireAdmin, async (c) => c.json(await getRegistration(c.env)));

settings.patch('/registration', requireAdmin, async (c) => {
  const b = await c.req.json<{ enabled?: boolean; domains?: string[] }>();
  await saveRegistration(c.env, { enabled: !!b.enabled, domains: Array.isArray(b.domains) ? b.domains : [] });
  return c.json(await getRegistration(c.env));
});

// ================= 身份源 =================

function normalizeIdentityConfig(kind: 'oidc' | 'ldap', raw: Record<string, unknown>, existingSecret = '') {
  if (kind === 'oidc') {
    const discoveryUrl = String(raw.discoveryUrl || '').trim();
    const clientId = String(raw.clientId || '').trim();
    const clientSecret = String(raw.clientSecret || '').trim() || existingSecret;
    if (!/^https:\/\//.test(discoveryUrl)) throw new HttpError(400, 'Discovery URL 必须是 https 地址');
    if (!clientId) throw new HttpError(400, '请填写 Client ID');
    if (!clientSecret) throw new HttpError(400, '请填写 Client Secret');
    return {
      discoveryUrl,
      clientId,
      clientSecret,
      scopes: String(raw.scopes || 'openid profile email').trim(),
      emailClaim: String(raw.emailClaim || '').trim(),
      autoCreate: raw.autoCreate !== false,
    };
  }
  const url = String(raw.url || '').trim();
  const bindDnTemplate = String(raw.bindDnTemplate || '').trim();
  if (!/^ldaps?:\/\//i.test(url)) throw new HttpError(400, 'LDAP 地址必须以 ldap:// 或 ldaps:// 开头');
  if (!bindDnTemplate.includes('{username}')) throw new HttpError(400, 'Bind DN 模板必须包含 {username}');
  return {
    url,
    bindDnTemplate,
    emailDomain: String(raw.emailDomain || '').trim().toLowerCase(),
    autoCreate: raw.autoCreate !== false,
  };
}

settings.get('/identity', requireAdmin, async (c) => {
  const rows = await listIdentityProviders(c.env);
  const providers = [];
  for (const row of rows) {
    const config = await readIdentityConfig(c.env, row);
    providers.push({
      id: row.id,
      kind: row.kind,
      name: row.name,
      enabled: !!row.enabled,
      config: publicIdentityConfig(row, config),
      created_at: row.created_at,
    });
  }
  return c.json({ providers });
});

settings.post('/identity', requireAdmin, async (c) => {
  const body = await c.req.json<{ kind?: 'oidc' | 'ldap'; name?: string; config?: Record<string, unknown> }>();
  const kind = body.kind;
  if (kind !== 'oidc' && kind !== 'ldap') throw new HttpError(400, '身份源类型必须是 oidc 或 ldap');
  const name = (body.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, '请填写名称');
  const config = normalizeIdentityConfig(kind, body.config || {});
  const id = uid('idp');
  const t = now();
  const stored = await writeIdentityConfig(c.env, { ...config, kind } as never);
  await c.env.DB.prepare('INSERT INTO identity_providers (id, kind, name, enabled, config, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)')
    .bind(id, kind, name, stored, t, t)
    .run();
  return c.json({ ok: true, id });
});

settings.patch('/identity/:id', requireAdmin, async (c) => {
  const row = await getIdentityProvider(c.env, c.req.param('id'));
  if (!row) throw new HttpError(404, '身份源不存在');
  const body = await c.req.json<{ name?: string; enabled?: boolean; config?: Record<string, unknown> }>();
  const current = await readIdentityConfig(c.env, row);
  const merged = { ...(current as unknown as Record<string, unknown>), ...(body.config || {}) };
  if (row.kind === 'oidc' && !String(body.config?.clientSecret || '').trim()) merged.clientSecret = (current as { clientSecret?: string }).clientSecret || '';
  const config = normalizeIdentityConfig(row.kind, merged);
  const stored = await writeIdentityConfig(c.env, { ...config, kind: row.kind } as never);
  await c.env.DB.prepare('UPDATE identity_providers SET name = COALESCE(?, name), enabled = COALESCE(?, enabled), config = ?, updated_at = ? WHERE id = ?')
    .bind(body.name?.trim().slice(0, 60) || null, body.enabled === undefined ? null : body.enabled ? 1 : 0, stored, now(), row.id)
    .run();
  return c.json({ ok: true });
});

settings.delete('/identity/:id', requireAdmin, async (c) => {
  await c.env.DB.prepare('DELETE FROM identity_providers WHERE id = ?').bind(c.req.param('id')).run();
  return c.json({ ok: true });
});

settings.post('/identity/:id/test', requireAdmin, async (c) => {
  const row = await getIdentityProvider(c.env, c.req.param('id'));
  if (!row) throw new HttpError(404, '身份源不存在');
  const config = await readIdentityConfig(c.env, row);
  try {
    if (row.kind === 'oidc') {
      const discovery = await discover(config as { discoveryUrl: string });
      return c.json({ ok: true, detail: `Discovery 正常：${discovery.issuer}` });
    }
    const result = await ldapReachable((config as { url: string }).url);
    return c.json(result);
  } catch (e) {
    return c.json({ ok: false, detail: (e as Error).message });
  }
});

settings.get('/users', requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.default_from, u.is_active, u.last_login_at, u.created_at,
       p.name AS idp_name,
       EXISTS(SELECT 1 FROM user_mfa m WHERE m.user_id = u.id AND m.enabled = 1) AS mfa_enabled
     FROM users u LEFT JOIN identity_providers p ON p.id = u.idp_id
     ORDER BY u.created_at`,
  ).all();
  return c.json({ users: results });
});

settings.post('/users', requireAdmin, async (c) => {
  const b = await c.req.json<{ email: string; password: string; name?: string; role?: 'admin' | 'member'; createMailbox?: boolean }>();
  const email = (b.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, '邮箱格式不正确');
  if (!b.password || b.password.length < 8) throw new HttpError(400, '初始密码至少 8 位');
  const exists = await c.env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first();
  if (exists) throw new HttpError(409, '该邮箱已存在');
  const id = await createUserWithMailbox(c.env, {
    email,
    password: b.password,
    name: b.name || email.split('@')[0],
    role: b.role === 'admin' ? 'admin' : 'member',
    createMailbox: b.createMailbox !== false,
  });
  return c.json({ ok: true, id });
});

settings.patch('/users/:id', requireAdmin, async (c) => {
  const me = currentUser(c);
  const id = c.req.param('id');
  const b = await c.req.json<{ name?: string; role?: 'admin' | 'member'; is_active?: boolean; password?: string }>();
  if (id === me.id && (b.role === 'member' || b.is_active === false)) throw new HttpError(400, '不能降级或禁用自己');
  if (b.password !== undefined && b.password.length < 8) throw new HttpError(400, '密码至少 8 位');
  const bump = b.password !== undefined || b.is_active === false || b.role !== undefined ? 1 : 0;
  await c.env.DB.prepare(
    `UPDATE users SET name = COALESCE(?, name), role = COALESCE(?, role), is_active = COALESCE(?, is_active),
       password_hash = COALESCE(?, password_hash), token_version = token_version + ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      b.name ?? null,
      b.role ?? null,
      b.is_active === undefined ? null : b.is_active ? 1 : 0,
      b.password ? await hashPassword(b.password) : null,
      bump,
      now(),
      id,
    )
    .run();
  return c.json({ ok: true });
});

/** 管理员帮用户重置两步验证（用户丢失验证器与恢复码时使用） */
settings.delete('/users/:id/mfa', requireAdmin, async (c) => {
  const me = currentUser(c);
  const id = c.req.param('id');
  if (id === me.id) throw new HttpError(400, '请在设置 → 两步验证里关闭自己的验证');
  const user = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first();
  if (!user) throw new HttpError(404, '用户不存在');
  await c.env.DB.prepare('DELETE FROM user_mfa WHERE user_id = ?').bind(id).run();
  await c.env.DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(now(), id).run();
  return c.json({ ok: true });
});

settings.delete('/users/:id', requireAdmin, async (c) => {
  const me = currentUser(c);
  if (c.req.param('id') === me.id) throw new HttpError(400, '不能删除自己');
  await c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(c.req.param('id')).run();
  return c.json({ ok: true });
});

// ================= 服务状态 =================

settings.get('/status', async (c) => {
  const snapshot = await loadServiceSnapshot(c.env);
  // 只读查询，不在 GET 里创建域名；发件地址按主域名或 MAIL_DOMAINS 推导
  const row = await c.env.DB.prepare('SELECT name FROM domains WHERE is_active = 1 ORDER BY created_at LIMIT 1').first<{ name: string }>();
  const domain = row?.name || (c.env.MAIL_DOMAINS || '').split(',')[0]?.trim() || null;
  return c.json({
    ...snapshot,
    alert: {
      from: domain ? `alert@${domain}` : null,
      to: (c.env.ADMIN_EMAIL || '').trim() || null,
    },
    policy: {
      intervalMinutes: CHECK_INTERVAL_MINUTES,
      alertAfter: ALERT_AFTER,
      cooldownHours: REALERT_HOURS,
    },
  });
});

/** 管理员手动触发一次检查，结果与定时任务共用 */
settings.post('/status/check', requireAdmin, async (c) => {
  return c.json(await checkServices(c.env));
});

/** 发送一封 AI 故障测试告警，验证 alert@ → ADMIN_EMAIL 的邮件链路 */
settings.post('/status/test-alert', requireAdmin, async (c) => {
  const user = currentUser(c);
  const mail = renderAIFailoverEmail({
    appName: c.env.APP_NAME || 'InboxHQ',
    at: Date.now(),
    failures: [
      {
        name: 'Google Gemini',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        error: 'User location is not supported for the API use.（测试告警，并非真实故障）',
      },
    ],
    used: { name: 'OpenAI', provider: 'openai', model: 'gpt-4o-mini' },
    action: '测试告警',
    userEmail: user.email,
    test: true,
  });
  const ok = await sendAdminAlert(c.env, { ...mail, tag: 'test-alert', template: 'ai-failover-v1' });
  if (!ok) throw new HttpError(500, '没有可用的管理员收件人或发件域名');
  return c.json({ ok: true });
});

// ================= 签名 =================

settings.get('/signatures', async (c) => {
  const user = currentUser(c);
  const { results } = await c.env.DB.prepare('SELECT * FROM signatures WHERE user_id = ? ORDER BY is_default DESC, created_at').bind(user.id).all();
  // 附带可用的域名默认签名
  const boxes = await accessibleMailboxes(c.env, user);
  const domainIds = [...new Set(boxes.map((b) => b.domain_id))];
  const domainSigs = domainIds.length
    ? (
        await c.env.DB.prepare(
          `SELECT id, name, signature_html FROM domains WHERE id IN (${domainIds.map(() => '?').join(',')}) AND signature_html != ''`,
        )
          .bind(...domainIds)
          .all()
      ).results
    : [];
  return c.json({ signatures: results, domainSignatures: domainSigs });
});

settings.post('/signatures', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ name: string; html: string; mailbox_id?: string | null; is_default?: boolean }>();
  if (!b.name?.trim()) throw new HttpError(400, '请填写签名名称');
  const id = uid('sig');
  if (b.is_default) await c.env.DB.prepare('UPDATE signatures SET is_default = 0 WHERE user_id = ?').bind(user.id).run();
  await c.env.DB.prepare('INSERT INTO signatures (id, user_id, name, html, mailbox_id, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, user.id, b.name.trim(), b.html || '', b.mailbox_id || null, b.is_default ? 1 : 0, now())
    .run();
  return c.json({ ok: true, id });
});

settings.patch('/signatures/:id', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ name?: string; html?: string; mailbox_id?: string | null; is_default?: boolean }>();
  if (b.is_default) await c.env.DB.prepare('UPDATE signatures SET is_default = 0 WHERE user_id = ?').bind(user.id).run();
  await c.env.DB.prepare(
    `UPDATE signatures SET name = COALESCE(?, name), html = COALESCE(?, html), is_default = COALESCE(?, is_default),
       mailbox_id = CASE WHEN ? THEN ? ELSE mailbox_id END WHERE id = ? AND user_id = ?`,
  )
    .bind(
      b.name ?? null,
      b.html ?? null,
      b.is_default === undefined ? null : b.is_default ? 1 : 0,
      b.mailbox_id !== undefined ? 1 : 0,
      b.mailbox_id || null,
      c.req.param('id'),
      user.id,
    )
    .run();
  return c.json({ ok: true });
});

settings.delete('/signatures/:id', async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare('DELETE FROM signatures WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

// ================= AI 渠道 =================

settings.get('/ai-configs', async (c) => {
  const user = currentUser(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, user_id, name, provider, base_url, api_key_hint, model, system_prompt, temperature, is_enabled, is_default, updated_at
     FROM ai_configs WHERE user_id = ? OR user_id IS NULL ORDER BY (user_id IS NULL), is_default DESC, created_at`,
  )
    .bind(user.id)
    .all<Record<string, unknown>>();
  const env = envConfig(c.env);
  return c.json({
    configs: results.map((r) => ({ ...r, scope: r.user_id ? 'personal' : 'global', is_enabled: !!r.is_enabled, is_default: !!r.is_default })),
    providers: Object.entries(PROVIDER_DEFAULTS).map(([id, v]) => ({ id, ...v })),
    envDefault: env ? { provider: env.provider, baseUrl: env.baseUrl, model: env.model, keyHint: maskKey(env.apiKey) } : null,
  });
});

interface AIConfigInput {
  name?: string;
  provider?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
  system_prompt?: string;
  temperature?: number;
  is_enabled?: boolean;
  is_default?: boolean;
  scope?: 'personal' | 'global';
}

settings.post('/ai-configs', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<AIConfigInput>();
  if (!b.provider || !isProvider(b.provider)) throw new HttpError(400, '不支持的服务商');
  const scopeUser = b.scope === 'global' ? null : user.id;
  if (scopeUser === null && user.role !== 'admin') throw new HttpError(403, '只有管理员可以创建全局 AI 渠道');
  const def = PROVIDER_DEFAULTS[b.provider];
  const model = (b.model || '').trim(); // 留空 = 自动使用最新可用模型
  const baseUrl = (b.base_url || def.baseUrl).trim();
  if (!baseUrl) throw new HttpError(400, '请填写 Base URL');
  const id = uid('ai');
  const ts = now();
  if (b.is_default) {
    await c.env.DB.prepare(scopeUser ? 'UPDATE ai_configs SET is_default = 0 WHERE user_id = ?' : 'UPDATE ai_configs SET is_default = 0 WHERE user_id IS NULL')
      .bind(...(scopeUser ? [scopeUser] : []))
      .run();
  }
  await c.env.DB.prepare(
    `INSERT INTO ai_configs (id, user_id, name, provider, base_url, api_key_enc, api_key_hint, model, system_prompt, temperature, is_enabled, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      scopeUser,
      (b.name || def.label).trim(),
      b.provider,
      baseUrl,
      await encryptSecret(b.api_key || '', encryptionSecret(c.env)),
      maskKey(b.api_key || ''),
      model,
      b.system_prompt || '',
      clampTemp(b.temperature),
      b.is_enabled === false ? 0 : 1,
      b.is_default ? 1 : 0,
      ts,
      ts,
    )
    .run();
  return c.json({ ok: true, id });
});

function clampTemp(t: number | undefined): number {
  const n = typeof t === 'number' && Number.isFinite(t) ? t : 0.4;
  return Math.max(0, Math.min(2, n));
}

async function loadOwnConfig(c: { env: AppEnv['Bindings'] }, user: ReturnType<typeof currentUser>, id: string) {
  const row = await c.env.DB.prepare('SELECT * FROM ai_configs WHERE id = ?').bind(id).first<Record<string, unknown> & { user_id: string | null }>();
  if (!row) throw new HttpError(404, 'AI 渠道不存在');
  if (row.user_id ? row.user_id !== user.id : user.role !== 'admin') throw new HttpError(403, '无权修改该渠道');
  return row;
}

settings.patch('/ai-configs/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  const row = await loadOwnConfig(c, user, id);
  const b = await c.req.json<AIConfigInput>();
  if (b.provider && !isProvider(b.provider)) throw new HttpError(400, '不支持的服务商');
  // 管理员可以在「个人 / 全局」之间切换渠道范围
  let owner = row.user_id;
  if (b.scope && user.role === 'admin') owner = b.scope === 'global' ? null : row.user_id || user.id;
  if (b.scope && user.role !== 'admin' && b.scope === 'global' && row.user_id) throw new HttpError(403, '只有管理员可以设置全局 AI 渠道');
  if (owner !== row.user_id) {
    await c.env.DB.prepare('UPDATE ai_configs SET user_id = ? WHERE id = ?').bind(owner, id).run();
  }
  if (b.is_default) {
    await c.env.DB.prepare(owner ? 'UPDATE ai_configs SET is_default = 0 WHERE user_id = ? AND id != ?' : 'UPDATE ai_configs SET is_default = 0 WHERE user_id IS NULL AND id != ?')
      .bind(...(owner ? [owner, id] : [id]))
      .run();
  }
  const keyEnc = b.api_key ? await encryptSecret(b.api_key, encryptionSecret(c.env)) : null;
  await c.env.DB.prepare(
    `UPDATE ai_configs SET name = COALESCE(?, name), provider = COALESCE(?, provider), base_url = COALESCE(?, base_url),
       api_key_enc = COALESCE(?, api_key_enc), api_key_hint = COALESCE(?, api_key_hint), model = COALESCE(?, model),
       system_prompt = COALESCE(?, system_prompt), temperature = COALESCE(?, temperature), is_enabled = COALESCE(?, is_enabled),
       is_default = COALESCE(?, is_default), updated_at = ? WHERE id = ?`,
  )
    .bind(
      b.name ?? null,
      b.provider ?? null,
      b.base_url ?? null,
      keyEnc,
      b.api_key ? maskKey(b.api_key) : null,
      b.model ?? null,
      b.system_prompt ?? null,
      b.temperature === undefined ? null : clampTemp(b.temperature),
      b.is_enabled === undefined ? null : b.is_enabled ? 1 : 0,
      b.is_default === undefined ? null : b.is_default ? 1 : 0,
      now(),
      id,
    )
    .run();
  return c.json({ ok: true });
});

settings.delete('/ai-configs/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  await loadOwnConfig(c, user, id);
  await c.env.DB.prepare('DELETE FROM ai_configs WHERE id = ?').bind(id).run();
  return c.json({ ok: true });
});

/**
 * 根据请求体确定要用的 AI 配置：
 * - id：已保存渠道（编辑时表单里填了新的 Key / Base URL / 服务商会覆盖保存的值）
 * - env=true：环境变量渠道
 * - 其余：表单里的临时配置
 */
async function configFromBody(c: Context<AppEnv>, b: AIConfigInput & { id?: string; env?: boolean }): Promise<AIConfig> {
  const user = currentUser(c);
  if (b.id) {
    const row = await c.env.DB.prepare('SELECT * FROM ai_configs WHERE id = ? AND (user_id IS NULL OR user_id = ?)').bind(b.id, user.id).first();
    if (!row) throw new HttpError(404, 'AI 渠道不存在');
    const cfg = await rowToConfig(c.env, row as never);
    if (b.provider && isProvider(b.provider)) cfg.provider = b.provider;
    if (b.base_url) cfg.baseUrl = b.base_url;
    if (b.api_key) cfg.apiKey = b.api_key;
    if (b.model) cfg.model = b.model;
    return cfg;
  }
  if (b.env) {
    const cfg = envConfig(c.env);
    if (!cfg) throw new HttpError(400, '未设置 AI_API_KEY 环境变量');
    return cfg;
  }
  if (!b.provider || !isProvider(b.provider)) throw new HttpError(400, '不支持的服务商');
  const def = PROVIDER_DEFAULTS[b.provider];
  return {
    id: null,
    name: b.name || def.label,
    provider: b.provider,
    baseUrl: b.base_url || def.baseUrl,
    apiKey: b.api_key || '',
    model: (b.model || '').trim(),
    systemPrompt: '',
    temperature: 0.2,
    env: c.env,
  };
}

/** 测试连接：可传 id（已保存渠道）、env=true（环境变量渠道）或临时配置 */
settings.post('/ai-configs/test', async (c) => {
  const cfg = await configFromBody(c, await c.req.json());
  const started = Date.now();
  const r = await chatWithFallback(cfg, '', [{ role: 'user', content: '请只回复两个字：成功' }], { maxTokens: 20 });
  return c.json({
    ok: true,
    reply: r.text.trim().slice(0, 100),
    latencyMs: Date.now() - started,
    model: r.model,
    configuredModel: cfg.model,
    fellBack: r.fellBack,
    provider: cfg.provider,
  });
});

/** 从服务商实时获取可用模型，并挑出最新的 3 个常用模型 */
settings.post('/ai-configs/models', async (c) => {
  const cfg = await configFromBody(c, await c.req.json());
  const list = await listModels(cfg);
  return c.json({ ...list, current: cfg.model, currentAvailable: list.all.includes(cfg.model) });
});

// ================= 垃圾邮件与安全 =================

settings.get('/junk', async (c) => {
  const user = currentUser(c);
  const [junk, rules] = await Promise.all([getJunkSettings(c.env, user.id), listRules(c.env, user.id)]);
  return c.json({ settings: junk, blocked: rules.filter((r) => r.kind === 'block'), safe: rules.filter((r) => r.kind === 'safe') });
});

settings.patch('/junk', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<Partial<JunkSettings>>();
  return c.json({ settings: await saveJunkSettings(c.env, user.id, b) });
});

// ================= 收件规则 =================

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function cleanRule(b: { name?: unknown; cond?: RuleCond; action?: RuleAction }) {
  const cond: RuleCond = { from: str(b.cond?.from), to: str(b.cond?.to), subject: str(b.cond?.subject), body: str(b.cond?.body) };
  if (!Object.values(cond).some(Boolean)) throw new HttpError(400, '至少填写一个条件');
  const a = b.action || {};
  const action: RuleAction = { label: str(a.label, 40).replace(/[/%]/g, ''), archive: !!a.archive, trash: !!a.trash, read: !!a.read, star: !!a.star, stop: !!a.stop };
  if (!action.label && !action.archive && !action.trash && !action.read && !action.star) throw new HttpError(400, '至少选择一个动作');
  return { name: str(b.name, 60) || '未命名规则', cond, action };
}

settings.get('/rules', async (c) => {
  const user = currentUser(c);
  const { results } = await c.env.DB.prepare('SELECT * FROM mail_rules WHERE user_id = ? ORDER BY sort, created_at').bind(user.id).all<Record<string, unknown>>();
  return c.json({ rules: results.map((r) => ({ ...r, cond: parseJSON(r.cond as string, {}), action: parseJSON(r.action as string, {}), enabled: !!r.enabled })) });
});

settings.post('/rules', async (c) => {
  const user = currentUser(c);
  const r = cleanRule(await c.req.json());
  const n = await c.env.DB.prepare('SELECT count(*) n, COALESCE(max(sort), 0) m FROM mail_rules WHERE user_id = ?').bind(user.id).first<{ n: number; m: number }>();
  if ((n?.n || 0) >= 100) throw new HttpError(400, '规则最多 100 条');
  const id = uid('rule');
  await c.env.DB.prepare('INSERT INTO mail_rules (id, user_id, name, cond, action, enabled, sort, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
    .bind(id, user.id, r.name, JSON.stringify(r.cond), JSON.stringify(r.action), (n?.m || 0) + 1, now())
    .run();
  return c.json({ ok: true, id });
});

settings.patch('/rules/:id', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ name?: string; cond?: RuleCond; action?: RuleAction; enabled?: boolean }>();
  if (b.cond || b.action) {
    const r = cleanRule(b);
    await c.env.DB.prepare('UPDATE mail_rules SET name = ?, cond = ?, action = ? WHERE id = ? AND user_id = ?')
      .bind(r.name, JSON.stringify(r.cond), JSON.stringify(r.action), c.req.param('id'), user.id)
      .run();
  }
  if (typeof b.enabled === 'boolean') await c.env.DB.prepare('UPDATE mail_rules SET enabled = ? WHERE id = ? AND user_id = ?').bind(b.enabled ? 1 : 0, c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

settings.delete('/rules/:id', async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare('DELETE FROM mail_rules WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

// ================= 自动回复 =================

settings.get('/auto-reply', async (c) => {
  const user = currentUser(c);
  const row = await c.env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(autoReplyKey(user.id)).first<{ value: string }>();
  return c.json({ autoReply: parseJSON<AutoReply>(row?.value, { enabled: false, subject: '', body: '', start: null, end: null, contactsOnly: false }) });
});

settings.patch('/auto-reply', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<Partial<AutoReply>>();
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const ar: AutoReply = { enabled: !!b.enabled, subject: str(b.subject), body: str(b.body, 5000), start: num(b.start), end: num(b.end), contactsOnly: !!b.contactsOnly };
  if (ar.enabled && !ar.body) throw new HttpError(400, '请填写回复内容');
  await c.env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(autoReplyKey(user.id), JSON.stringify(ar), now())
    .run();
  return c.json({ ok: true, autoReply: ar });
});

settings.post('/sender-rules', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ kind: 'block' | 'safe'; pattern: string; apply?: boolean }>();
  if (b.kind !== 'block' && b.kind !== 'safe') throw new HttpError(400, '类型无效');
  const pattern = await addRule(c.env, user.id, b.kind, b.pattern || '');
  if (!pattern) throw new HttpError(400, '请输入完整邮箱地址（user@example.com）或域名（example.com）');
  let moved = 0;
  // apply：拦截时把该发件人 / 域名已有的邮件也移到垃圾邮件
  if (b.apply && b.kind === 'block') {
    const boxes = (await accessibleMailboxes(c.env, user)).map((m) => m.id);
    if (boxes.length) {
      const cond = pattern.startsWith('@') ? `(from_address LIKE ? OR from_address LIKE ?)` : 'from_address = ?';
      const args = pattern.startsWith('@') ? [`%${pattern}`, `%.${pattern.slice(1)}`] : [pattern];
      const r = await c.env.DB.prepare(
        `UPDATE threads SET ai_is_spam = 1, spam_reason = ?, spam_at = ? WHERE ai_is_spam = 0 AND is_trashed = 0
         AND mailbox_id IN (${boxes.map(() => '?').join(',')})
         AND id IN (SELECT thread_id FROM messages WHERE direction = 'inbound' AND ${cond})`,
      )
        .bind(`发件人在拦截名单中（${pattern}）`, Date.now(), ...boxes, ...args)
        .run();
      moved = r.meta.changes || 0;
    }
  }
  return c.json({ ok: true, pattern, moved });
});

settings.delete('/sender-rules/:id', async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare('DELETE FROM sender_rules WHERE id = ? AND user_id = ?').bind(c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

// ================= 邮件背景壁纸 =================

const WALLPAPER_MAX = 8 * 1024 * 1024;

async function wallpaperConf(env: AppEnv['Bindings'], userId: string): Promise<{ id: string; dim: number; key: string | null }> {
  const raw = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(`wallpaper:${userId}`).first<{ value: string }>();
  try {
    const v = JSON.parse(raw?.value || '{}');
    return { id: typeof v.id === 'string' ? v.id : 'none', dim: typeof v.dim === 'number' ? v.dim : 30, key: v.key || null };
  } catch {
    return { id: 'none', dim: 30, key: null };
  }
}

async function saveWallpaperConf(env: AppEnv['Bindings'], userId: string, v: { id: string; dim: number; key: string | null }) {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(`wallpaper:${userId}`, JSON.stringify(v), now())
    .run();
}

settings.get('/wallpaper', async (c) => {
  const user = currentUser(c);
  const w = await wallpaperConf(c.env, user.id);
  return c.json({ id: w.id, dim: w.dim, hasCustom: !!w.key });
});

settings.patch('/wallpaper', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ id?: string; dim?: number }>();
  const w = await wallpaperConf(c.env, user.id);
  if (typeof b.id === 'string' && /^[a-z0-9_-]{1,32}$/.test(b.id)) {
    if (b.id === 'custom' && !w.key) throw new HttpError(400, '请先上传自定义壁纸');
    w.id = b.id;
  }
  if (typeof b.dim === 'number' && Number.isFinite(b.dim)) w.dim = Math.max(0, Math.min(80, Math.round(b.dim)));
  await saveWallpaperConf(c.env, user.id, w);
  return c.json({ ok: true, id: w.id, dim: w.dim });
});

settings.post('/wallpaper/upload', async (c) => {
  const user = currentUser(c);
  const form = await c.req.formData();
  const f = form.get('file');
  if (!f || typeof f === 'string') throw new HttpError(400, '请选择图片');
  if (!/^image\/(png|jpe?g|webp|gif|avif)$/.test(f.type)) throw new HttpError(400, '只支持 PNG / JPG / WebP / GIF / AVIF 图片');
  if (f.size > WALLPAPER_MAX) throw new HttpError(413, '图片不能超过 8MB');
  const w = await wallpaperConf(c.env, user.id);
  const key = `wallpapers/${user.id}/${uid()}`;
  await c.env.BUCKET.put(key, f.stream(), { httpMetadata: { contentType: f.type } });
  if (w.key) await c.env.BUCKET.delete(w.key);
  await saveWallpaperConf(c.env, user.id, { id: 'custom', dim: w.dim, key });
  return c.json({ ok: true });
});

settings.get('/wallpaper/image', async (c) => {
  const user = currentUser(c);
  const w = await wallpaperConf(c.env, user.id);
  if (!w.key) throw new HttpError(404, '没有自定义壁纸');
  const obj = await c.env.BUCKET.get(w.key);
  if (!obj) throw new HttpError(404, '壁纸文件已丢失');
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
});

// ================= API Key =================

settings.get('/api-keys', async (c) => {
  const user = currentUser(c);
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, key_prefix, scope, last_used_at, expires_at, revoked_at, created_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC',
  )
    .bind(user.id)
    .all();
  return c.json({ keys: results });
});

settings.post('/api-keys', async (c) => {
  const user = currentUser(c);
  if (user.via === 'api_key') throw new HttpError(403, '不能使用 API Key 创建新的 API Key');
  const { name, expiresInDays, scope, userId } = await c.req.json<{
    name: string;
    expiresInDays?: number;
    scope?: 'full' | 'mail';
    /** 管理员可以为其他用户创建客户端密码；普通用户只能创建自己的 */
    userId?: string;
  }>();
  const targetId = (userId || user.id).trim();
  let targetEmail = user.email;
  if (targetId !== user.id) {
    if (user.role !== 'admin') throw new HttpError(403, '只有管理员可以为其他用户创建客户端密码');
    const target = await c.env.DB.prepare('SELECT id, email, is_active FROM users WHERE id = ?')
      .bind(targetId)
      .first<{ id: string; email: string; is_active: number }>();
    if (!target) throw new HttpError(404, '用户不存在');
    if (!target.is_active) throw new HttpError(400, '该用户已停用，不能创建客户端密码');
    targetEmail = target.email;
  }
  // 为其他用户创建时只允许 client password 范围，避免管理员顺手签发 full API Key
  const targetScope = targetId === user.id && scope === 'full' ? 'full' : 'mail';
  const key = generateApiKey();
  const id = uid('key');
  await c.env.DB.prepare('INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, expires_at, created_at, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(
      id,
      targetId,
      (name || 'API Key').trim(),
      `${key.slice(0, 10)}…`,
      await sha256Hex(key),
      expiresInDays ? now() + expiresInDays * 86400_000 : null,
      now(),
      targetScope,
    )
    .run();
  return c.json({ ok: true, id, key, userId: targetId, email: targetEmail, message: '请立即复制保存，此 Key 只显示一次' });
});

settings.delete('/api-keys/:id', async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ?').bind(now(), c.req.param('id'), user.id).run();
  return c.json({ ok: true });
});

export default settings;
