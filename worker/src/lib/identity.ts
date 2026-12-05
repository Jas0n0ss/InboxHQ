/** 企业身份源：读取配置、解密密钥、首次登录自动建号。 */
import type { Env } from '../env';
import { encryptionSecret, HttpError } from './auth';
import { decryptSecret, encryptSecret } from './crypto';
import { createUserWithMailbox } from './db';
import type { LdapConfig } from './ldap';
import type { OidcConfig } from './oidc';
import { now, parseJSON } from './util';

export type IdentityKind = 'oidc' | 'ldap';

export interface IdentityRow {
  id: string;
  kind: IdentityKind;
  name: string;
  enabled: number;
  config: string;
  created_at: number;
  updated_at: number;
}

export type IdentityConfig = OidcConfig | LdapConfig;

export interface SessionIdentityUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  token_version: number;
}

export async function listIdentityProviders(env: Env, enabledOnly = false): Promise<IdentityRow[]> {
  const sql = enabledOnly
    ? 'SELECT id, kind, name, enabled, config, created_at, updated_at FROM identity_providers WHERE enabled = 1 ORDER BY created_at'
    : 'SELECT id, kind, name, enabled, config, created_at, updated_at FROM identity_providers ORDER BY created_at';
  const { results } = await env.DB.prepare(sql).all<IdentityRow>();
  return results;
}

export async function getIdentityProvider(env: Env, id: string): Promise<IdentityRow | null> {
  return env.DB.prepare('SELECT id, kind, name, enabled, config, created_at, updated_at FROM identity_providers WHERE id = ?').bind(id).first<IdentityRow>();
}

export async function readIdentityConfig(env: Env, row: IdentityRow): Promise<IdentityConfig> {
  const raw = parseJSON<Record<string, unknown>>(row.config, {});
  if (row.kind === 'oidc') {
    const config = raw as unknown as OidcConfig;
    return { ...config, clientSecret: await decryptSecret(config.clientSecret || '', encryptionSecret(env)) };
  }
  return raw as unknown as LdapConfig;
}

export async function writeIdentityConfig(env: Env, config: IdentityConfig & { kind: IdentityKind }): Promise<string> {
  if (config.kind === 'oidc') {
    const { kind, ...rest } = config as OidcConfig & { kind: 'oidc' };
    return JSON.stringify({ ...rest, clientSecret: await encryptSecret(rest.clientSecret || '', encryptionSecret(env)) });
  }
  const { kind, ...rest } = config as LdapConfig & { kind: 'ldap' };
  return JSON.stringify(rest);
}

/** 只返回给管理员看的配置：密钥换成 hasSecret 标记 */
export function publicIdentityConfig(row: IdentityRow, config: IdentityConfig) {
  if (row.kind === 'oidc') {
    const { clientSecret, ...rest } = config as OidcConfig;
    return { ...rest, hasSecret: !!clientSecret };
  }
  return config as LdapConfig;
}

async function emailDomainAllowed(env: Env, email: string): Promise<boolean> {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return false;
  const row = await env.DB.prepare('SELECT 1 FROM domains WHERE name = ? AND is_active = 1').bind(domain).first();
  if (row) return true;
  const configured = (env.MAIL_DOMAINS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(domain);
}

/** 按邮箱找到本地用户；不存在时按配置自动创建，并记录来源身份源 */
export async function ensureSsoUser(
  env: Env,
  provider: IdentityRow,
  config: IdentityConfig,
  email: string,
  name: string,
): Promise<SessionIdentityUser> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new HttpError(400, '身份源没有返回有效邮箱');
  if (!(await emailDomainAllowed(env, normalized))) {
    throw new HttpError(403, `邮箱域名 ${normalized.split('@')[1]} 不在已启用的邮件域名中，请联系管理员`);
  }

  const existing = await env.DB.prepare('SELECT id, email, name, role, is_active, token_version, idp_id FROM users WHERE email = ?')
    .bind(normalized)
    .first<SessionIdentityUser & { is_active: number; idp_id: string | null }>();
  if (existing) {
    if (!existing.is_active) throw new HttpError(403, '该账号已被停用，请联系管理员');
    // 管理员只能用本地密码登录：身份源里同名的人不能因此拿到管理员权限
    if (existing.role === 'admin') throw new HttpError(403, '管理员账号不能用企业身份源登录，请用邮箱和密码登录');
    // 不按邮箱自动关联：本地账号必须先用密码登录，在设置里亲手绑定这个身份源
    if (existing.idp_id !== provider.id)
      throw new HttpError(403, '这个邮箱已有本地账号。请先用邮箱和密码登录，在「设置 → 两步验证」里绑定这个身份源，之后才能用它登录');
    return existing;
  }

  if (!config.autoCreate) throw new HttpError(403, '该邮箱还没有开通账号，请联系管理员，或在身份源里开启自动建号');

  const id = await createUserWithMailbox(env, {
    email: normalized,
    password: crypto.randomUUID() + crypto.randomUUID(),
    name: name.trim().slice(0, 80) || normalized.split('@')[0],
    role: 'member',
  });
  await env.DB.prepare('UPDATE users SET idp_id = ?, updated_at = ? WHERE id = ?').bind(provider.id, now(), id).run();
  return { id, email: normalized, name: name.trim().slice(0, 80) || normalized.split('@')[0], role: 'member', token_version: 0 };
}
