/**
 * 两步验证（TOTP + 一次性恢复码）。
 * 登录分两段：密码通过后发 5 分钟的 challenge，验证码通过才发会话 JWT。
 */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { currentUser, encryptionSecret, HttpError, jwtSecret, requireAuth } from '../lib/auth';
import { decryptSecret, encryptSecret, signJWT, verifyJWT, verifyPassword } from '../lib/crypto';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUrl,
  verifyTotp,
} from '../lib/mfa';
import { issueSession } from '../lib/session';
import { bump, clearLimit, isLimited } from '../lib/ratelimit';
import { now } from '../lib/util';

const mfa = new Hono<AppEnv>();

const CHALLENGE_HOURS = 5 / 60; // 5 分钟
const FAIL_WINDOW = 10 * 60 * 1000;
const FAIL_LIMIT = 10;

interface MfaRow {
  user_id: string;
  secret: string;
  enabled: number;
  last_used_step: number;
  recovery_codes: string;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  password_hash: string;
  is_active: number;
  token_version: number;
}

async function loadMfa(env: Env, userId: string): Promise<MfaRow | null> {
  return env.DB.prepare('SELECT user_id, secret, enabled, last_used_step, recovery_codes FROM user_mfa WHERE user_id = ?')
    .bind(userId)
    .first<MfaRow>();
}

async function secretOf(env: Env, row: MfaRow): Promise<string> {
  const secret = await decryptSecret(row.secret, encryptionSecret(env));
  if (!secret) throw new HttpError(500, '两步验证配置损坏，请联系管理员');
  return secret;
}

function parseCodes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** 校验并消费一个验证码：TOTP 用 step 防重放，恢复码用 CAS 删除。 */
async function consumeCode(env: Env, userId: string, row: MfaRow, input: string): Promise<boolean> {
  const secret = await secretOf(env, row);
  const step = await verifyTotp(secret, input, row.last_used_step);
  if (step) {
    const result = await env.DB.prepare(
      'UPDATE user_mfa SET last_used_step = ?, updated_at = ? WHERE user_id = ? AND last_used_step < ?',
    )
      .bind(step, now(), userId, step)
      .run();
    return (result.meta.changes || 0) > 0;
  }

  const hash = await hashRecoveryCode(input);
  const codes = parseCodes(row.recovery_codes);
  if (!codes.includes(hash)) return false;
  const next = JSON.stringify(codes.filter((code) => code !== hash));
  const result = await env.DB.prepare(
    'UPDATE user_mfa SET recovery_codes = ?, updated_at = ? WHERE user_id = ? AND recovery_codes = ?',
  )
    .bind(next, now(), userId, row.recovery_codes)
    .run();
  return (result.meta.changes || 0) > 0;
}

async function requirePassword(env: Env, userId: string, password: string): Promise<void> {
  const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(userId).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new HttpError(400, '密码不正确');
}

/** 用挑战票据换取会话，验证码错误按 IP + 用户计数 */
mfa.post('/login', async (c) => {
  const body = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({}) as { challenge?: string; code?: string });
  const challenge = (body.challenge || '').trim();
  const code = (body.code || '').trim();
  if (!challenge || !code) throw new HttpError(400, '请输入验证码');

  const payload = await verifyJWT(challenge, jwtSecret(c.env));
  if (!payload || payload.purpose !== 'mfa') throw new HttpError(401, '验证已过期，请重新登录');

  const ip = c.req.header('CF-Connecting-IP') || 'local';
  const key = `mfa:${ip}:${payload.sub}`;
  if (await isLimited(c.env, key, FAIL_LIMIT)) throw new HttpError(429, '验证失败次数过多，请 10 分钟后再试');

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first<UserRow>();
  if (!user || !user.is_active || user.token_version !== payload.tv) {
    throw new HttpError(401, '账号状态已变化，请重新登录');
  }

  const row = await loadMfa(c.env, user.id);
  if (!row?.enabled) throw new HttpError(409, '该账号未开启两步验证');
  if (!(await consumeCode(c.env, user.id, row, code))) {
    await bump(c.env, key, FAIL_WINDOW);
    throw new HttpError(401, '验证码不正确');
  }

  await clearLimit(c.env, key);
  await c.env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now(), user.id).run();
  return c.json(await issueSession(c.env, user));
});

mfa.get('/', requireAuth, async (c) => {
  const row = await loadMfa(c.env, currentUser(c).id);
  return c.json({
    enabled: !!row?.enabled,
    pending: !!row && !row.enabled,
    recoveryCodesLeft: row ? parseCodes(row.recovery_codes).length : 0,
  });
});

/** 生成待确认的密钥；确认前不生效 */
mfa.post('/setup', requireAuth, async (c) => {
  const user = currentUser(c);
  const existing = await loadMfa(c.env, user.id);
  if (existing?.enabled) throw new HttpError(409, '两步验证已开启');

  const secret = generateTotpSecret();
  const encrypted = await encryptSecret(secret, encryptionSecret(c.env));
  const t = now();
  await c.env.DB.prepare(
    `INSERT INTO user_mfa (user_id, secret, enabled, last_used_step, recovery_codes, created_at, updated_at)
     VALUES (?, ?, 0, 0, '[]', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET secret = excluded.secret, enabled = 0, last_used_step = 0,
       recovery_codes = '[]', updated_at = excluded.updated_at`,
  )
    .bind(user.id, encrypted, t, t)
    .run();

  const issuer = c.env.APP_NAME || 'InboxHQ';
  return c.json({ secret, otpauth: otpauthUrl(user.email, secret, issuer), issuer });
});

/** 输入一次验证码，成功后启用并一次性返回恢复码 */
mfa.post('/enable', requireAuth, async (c) => {
  const user = currentUser(c);
  const { code } = await c.req.json<{ code?: string }>().catch(() => ({}) as { code?: string });
  const row = await loadMfa(c.env, user.id);
  if (!row) throw new HttpError(400, '请先生成密钥');
  if (row.enabled) throw new HttpError(409, '两步验证已开启');

  const key = `mfa-manage:${user.id}`;
  if (await isLimited(c.env, key, FAIL_LIMIT)) throw new HttpError(429, '尝试次数过多，请稍后再试');
  const secret = await secretOf(c.env, row);
  const step = await verifyTotp(secret, code || '', row.last_used_step);
  if (!step) {
    await bump(c.env, key, FAIL_WINDOW);
    throw new HttpError(400, '验证码不正确，请确认设备时间与验证器一致');
  }

  const recoveryCodes = generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map(hashRecoveryCode));
  await c.env.DB.prepare(
    'UPDATE user_mfa SET enabled = 1, last_used_step = ?, recovery_codes = ?, updated_at = ? WHERE user_id = ?',
  )
    .bind(step, JSON.stringify(hashes), now(), user.id)
    .run();
  await clearLimit(c.env, key);
  return c.json({ recoveryCodes });
});

/** 关闭两步验证：密码 + 验证码（TOTP 或恢复码），并使现有会话失效 */
mfa.post('/disable', requireAuth, async (c) => {
  const user = currentUser(c);
  const { password, code } = await c.req.json<{ password?: string; code?: string }>().catch(() => ({}) as { password?: string; code?: string });
  if (!password || !code) throw new HttpError(400, '请输入密码和验证码');
  const row = await loadMfa(c.env, user.id);
  if (!row?.enabled) throw new HttpError(409, '两步验证未开启');

  const key = `mfa-manage:${user.id}`;
  if (await isLimited(c.env, key, FAIL_LIMIT)) throw new HttpError(429, '尝试次数过多，请稍后再试');
  await requirePassword(c.env, user.id, password);
  if (!(await consumeCode(c.env, user.id, row, code))) {
    await bump(c.env, key, FAIL_WINDOW);
    throw new HttpError(400, '验证码不正确');
  }

  await c.env.DB.prepare('DELETE FROM user_mfa WHERE user_id = ?').bind(user.id).run();
  await c.env.DB.prepare('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?').bind(now(), user.id).run();
  await clearLimit(c.env, key);
  return c.json({ ok: true, message: '已关闭两步验证，请重新登录' });
});

/** 重新生成恢复码：需要密码 + 当前 TOTP，旧恢复码全部作废 */
mfa.post('/recovery-codes', requireAuth, async (c) => {
  const user = currentUser(c);
  const { password, code } = await c.req.json<{ password?: string; code?: string }>().catch(() => ({}) as { password?: string; code?: string });
  if (!password || !code) throw new HttpError(400, '请输入密码和验证码');
  const row = await loadMfa(c.env, user.id);
  if (!row?.enabled) throw new HttpError(409, '两步验证未开启');

  const key = `mfa-manage:${user.id}`;
  if (await isLimited(c.env, key, FAIL_LIMIT)) throw new HttpError(429, '尝试次数过多，请稍后再试');
  await requirePassword(c.env, user.id, password);
  const secret = await secretOf(c.env, row);
  const step = await verifyTotp(secret, code, row.last_used_step);
  if (!step) {
    await bump(c.env, key, FAIL_WINDOW);
    throw new HttpError(400, '验证码不正确');
  }

  const recoveryCodes = generateRecoveryCodes();
  const hashes = await Promise.all(recoveryCodes.map(hashRecoveryCode));
  await c.env.DB.prepare(
    'UPDATE user_mfa SET last_used_step = ?, recovery_codes = ?, updated_at = ? WHERE user_id = ?',
  )
    .bind(step, JSON.stringify(hashes), now(), user.id)
    .run();
  await clearLimit(c.env, key);
  return c.json({ recoveryCodes });
});

/** 登录第一步的辅助：给已启用两步验证的账号签发 5 分钟挑战票据 */
export async function issueMfaChallenge(env: Env, user: Pick<UserRow, 'id' | 'email' | 'role' | 'token_version'>): Promise<string> {
  return signJWT(
    { sub: user.id, email: user.email, role: user.role, tv: user.token_version, purpose: 'mfa' },
    jwtSecret(env),
    CHALLENGE_HOURS,
  );
}

export default mfa;
