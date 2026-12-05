import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv, AuthUser, Env } from '../env';
import { sha256Hex, verifyJWT } from './crypto';
import { now } from './util';

export function jwtSecret(env: Env): string {
  const s = env.JWT_SECRET;
  if (!s || s.length < 16) throw new HttpError(500, 'JWT_SECRET 未配置或过短（至少 16 位），请执行 wrangler secret put JWT_SECRET');
  return s;
}

export function encryptionSecret(env: Env): string {
  return env.ENCRYPTION_KEY || jwtSecret(env);
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  default_from: string | null;
  is_active: number;
  token_version: number;
}

/** 邮件客户端密码（scope = mail）能访问的接口：网关收信同步、发信、读取账号信息 */
export const MAIL_SCOPE = /^\/api\/(sync(\/|$)|send$|auth\/me$)/;

/** 支持三种凭据：Authorization: Bearer <JWT> / Authorization: Bearer cm_xxx / X-API-Key: cm_xxx */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('Authorization') || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const apiKey = c.req.header('X-API-Key') || (bearer.startsWith('cm_') ? bearer : '');

  let user: AuthUser | null = null;
  if (apiKey) {
    user = await authByApiKey(c.env, apiKey);
  } else if (bearer) {
    user = await authByJwt(c.env, bearer);
  }
  if (!user) return c.json({ error: '未登录或凭据无效' }, 401);
  if (user.scope === 'mail' && !MAIL_SCOPE.test(c.req.path)) return c.json({ error: '邮件客户端密码只能用于收发邮件' }, 403);
  c.set('user', user);
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('user')?.role !== 'admin') return c.json({ error: '需要管理员权限' }, 403);
  await next();
};

async function authByJwt(env: Env, token: string): Promise<AuthUser | null> {
  const payload = await verifyJWT(token, jwtSecret(env));
  if (!payload) return null;
  // 只接受会话票据；两步验证的临时 challenge 不能被当成登录态
  if (payload.purpose) return null;
  const u = await env.DB.prepare('SELECT id, email, name, role, default_from, is_active, token_version FROM users WHERE id = ?')
    .bind(payload.sub)
    .first<UserRow>();
  if (!u || !u.is_active || u.token_version !== payload.tv) return null;
  return { id: u.id, email: u.email, name: u.name, role: u.role, default_from: u.default_from, via: 'jwt' };
}

/**
 * API Key 校验结果在当前 isolate 内缓存 60 秒：邮件客户端经网关每个操作都会带 Key，
 * 省掉每次请求的一次数据库查询。吊销后最多 60 秒内失效。
 */
const keyCache = new Map<string, { user: AuthUser; exp: number }>();
const KEY_CACHE_MS = 60_000;

async function authByApiKey(env: Env, key: string): Promise<AuthUser | null> {
  const hash = await sha256Hex(key);
  const hit = keyCache.get(hash);
  if (hit && hit.exp > now()) return hit.user;
  const user = await lookupApiKey(env, hash);
  if (user) {
    if (keyCache.size > 500) keyCache.clear();
    keyCache.set(hash, { user, exp: now() + KEY_CACHE_MS });
  } else keyCache.delete(hash);
  return user;
}

async function lookupApiKey(env: Env, hash: string): Promise<AuthUser | null> {
  const row = await env.DB.prepare(
    `SELECT k.id AS key_id, k.scope, k.expires_at, k.revoked_at, k.last_used_at, u.id, u.email, u.name, u.role, u.default_from, u.is_active, u.token_version
     FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`,
  )
    .bind(hash)
    .first<UserRow & { key_id: string; scope: 'full' | 'mail'; expires_at: number | null; revoked_at: number | null; last_used_at: number | null }>();
  if (!row || row.revoked_at || !row.is_active) return null;
  if (row.expires_at && row.expires_at < now()) return null;
  // 邮件客户端每次操作都会带 Key 请求，最近使用时间每 5 分钟最多写一次，省掉一次数据库写入
  if (!row.last_used_at || now() - row.last_used_at > 5 * 60_000) {
    await env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now(), row.key_id).run();
  }
  return { id: row.id, email: row.email, name: row.name, role: row.role, default_from: row.default_from, via: 'api_key', scope: row.scope === 'mail' ? 'mail' : 'full' };
}

export function currentUser(c: Context<AppEnv>): AuthUser {
  return c.get('user');
}
