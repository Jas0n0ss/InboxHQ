/** 企业身份源登录：OIDC 授权码流程，以及 LDAP 简单绑定。 */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { HttpError } from '../lib/auth';
import { ensureSsoUser, getIdentityProvider, listIdentityProviders, readIdentityConfig } from '../lib/identity';
import { ldapSimpleBind } from '../lib/ldap';
import { buildAuthorizationUrl, claimEmail, claimName, discover, exchangeCode, randomToken, sha256Challenge, verifyIdToken, type OidcConfig } from '../lib/oidc';
import type { LdapConfig } from '../lib/ldap';
import { bump, isLimited } from '../lib/ratelimit';
import { issueSession } from '../lib/session';
import { now } from '../lib/util';

const sso = new Hono<AppEnv>();

const STATE_MINUTES = 10;
const CODE_MINUTES = 2;
const FAIL_LIMIT = 10;
const FAIL_WINDOW = 10 * 60 * 1000;

function loginError(message: string) {
  return message;
}

/** 登录页用：启用的身份源，只返回展示所需字段 */
sso.get('/providers', async (c) => {
  const rows = await listIdentityProviders(c.env, true);
  return c.json({ providers: rows.map((row) => ({ id: row.id, name: row.name, kind: row.kind })) });
});

/** 发起 OIDC 授权：生成 state、PKCE verifier 与 nonce，然后跳转到 IdP */
sso.get('/oidc/:id/start', async (c) => {
  const fail = (message: string) => c.redirect(`/?sso_error=${encodeURIComponent(message)}#/login`);
  try {
    const row = await getIdentityProvider(c.env, c.req.param('id'));
    if (!row?.enabled || row.kind !== 'oidc') return fail('身份源不存在或已停用');
    const config = (await readIdentityConfig(c.env, row)) as OidcConfig;
    const discovery = await discover(config);

    const state = randomToken(24);
    const verifier = randomToken(32);
    const nonce = randomToken(16);
    const t = now();
    await c.env.DB.prepare('DELETE FROM sso_states WHERE expires_at <= ?').bind(t).run();
    await c.env.DB.prepare('INSERT INTO sso_states (id, provider_id, verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(state, row.id, verifier, nonce, t + STATE_MINUTES * 60_000)
      .run();

    const redirectUri = `${new URL(c.req.url).origin}/api/auth/oidc/${row.id}/callback`;
    const url = buildAuthorizationUrl(discovery, {
      clientId: config.clientId,
      redirectUri,
      state,
      nonce,
      challenge: await sha256Challenge(verifier),
      scopes: config.scopes || 'openid profile email',
    });
    return c.redirect(url);
  } catch (e) {
    return fail(`OIDC 登录失败：${(e as Error).message}`);
  }
});

/** IdP 回调：校验 state、换 token、验签、找到或创建本地用户，再发一次性 code 回前端 */
sso.get('/oidc/:id/callback', async (c) => {
  const fail = (message: string) => c.redirect(`/?sso_error=${encodeURIComponent(loginError(message))}#/login`);
  try {
    const row = await getIdentityProvider(c.env, c.req.param('id'));
    if (!row?.enabled || row.kind !== 'oidc') return fail('身份源不存在或已停用');
    if (c.req.query('error')) return fail(c.req.query('error_description') || c.req.query('error') || '授权被取消');

    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) return fail('缺少授权参数');

    const saved = await c.env.DB.prepare('SELECT provider_id, verifier, nonce, expires_at FROM sso_states WHERE id = ?')
      .bind(state)
      .first<{ provider_id: string; verifier: string; nonce: string; expires_at: number }>();
    await c.env.DB.prepare('DELETE FROM sso_states WHERE id = ?').bind(state).run();
    if (!saved || saved.provider_id !== row.id || saved.expires_at <= now()) return fail('登录已过期，请重新发起');

    const config = (await readIdentityConfig(c.env, row)) as OidcConfig;
    const discovery = await discover(config);
    const tokens = await exchangeCode(discovery, config, {
      code,
      redirectUri: `${new URL(c.req.url).origin}/api/auth/oidc/${row.id}/callback`,
      verifier: saved.verifier,
    });
    const jwksRes = await fetch(discovery.jwks_uri, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (!jwksRes.ok) return fail(`获取 OIDC 公钥失败（HTTP ${jwksRes.status}）`);
    const jwks = (await jwksRes.json()) as { keys: { kid?: string; kty: string; n?: string; e?: string }[] };
    const claims = await verifyIdToken(tokens.idToken, {
      issuer: discovery.issuer,
      audience: config.clientId,
      jwks,
      nonce: saved.nonce,
    });
    const email = claimEmail(claims, config.emailClaim);
    if (!email) return fail('身份源没有返回邮箱地址');

    const user = await ensureSsoUser(c.env, row, config, email, claimName(claims));
    const ssoCode = randomToken(32);
    const t = now();
    await c.env.DB.prepare('DELETE FROM sso_codes WHERE expires_at <= ?').bind(t).run();
    await c.env.DB.prepare('INSERT INTO sso_codes (code, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(ssoCode, user.id, t + CODE_MINUTES * 60_000)
      .run();
    return c.redirect(`/?sso=${ssoCode}#/login`);
  } catch (e) {
    return fail((e as Error).message || 'OIDC 登录失败');
  }
});

/** 一次性 code 换会话 */
sso.post('/sso/exchange', async (c) => {
  const { code } = await c.req.json<{ code?: string }>().catch(() => ({}) as { code?: string });
  if (!code) throw new HttpError(400, '缺少登录凭据');
  const row = await c.env.DB.prepare('SELECT user_id, expires_at FROM sso_codes WHERE code = ?').bind(code).first<{ user_id: string; expires_at: number }>();
  await c.env.DB.prepare('DELETE FROM sso_codes WHERE code = ?').bind(code).run();
  if (!row || row.expires_at <= now()) throw new HttpError(401, '登录已过期，请重试');

  const user = await c.env.DB.prepare('SELECT id, email, name, role, is_active, token_version FROM users WHERE id = ?')
    .bind(row.user_id)
    .first<{ id: string; email: string; name: string; role: 'admin' | 'member'; is_active: number; token_version: number }>();
  if (!user || !user.is_active) throw new HttpError(403, '账号不可用');
  await c.env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now(), user.id).run();
  return c.json(await issueSession(c.env, user));
});

/** LDAP 登录：按 Bind DN 模板直接绑定，不做目录搜索 */
sso.post('/ldap/login', async (c) => {
  const body = await c.req.json<{ providerId?: string; username?: string; password?: string }>().catch(() => ({}) as { providerId?: string; username?: string; password?: string });
  const providerId = (body.providerId || '').trim();
  const username = (body.username || '').trim();
  const password = body.password || '';
  if (!providerId || !username || !password) throw new HttpError(400, '请输入企业账号和密码');

  const row = await getIdentityProvider(c.env, providerId);
  if (!row?.enabled || row.kind !== 'ldap') throw new HttpError(404, '身份源不存在或已停用');
  const config = (await readIdentityConfig(c.env, row)) as LdapConfig;

  const ip = c.req.header('CF-Connecting-IP') || 'local';
  const key = `ldap:${ip}:${row.id}`;
  if (await isLimited(c.env, key, FAIL_LIMIT)) throw new HttpError(429, '登录失败次数过多，请 10 分钟后再试');

  if (!/^[A-Za-z0-9._@-]{1,128}$/.test(username)) throw new HttpError(400, '企业账号只能包含字母、数字、点、下划线、连字符或 @');
  const email = (username.includes('@') ? username : config.emailDomain ? `${username}@${config.emailDomain}` : '').toLowerCase();
  if (!email) throw new HttpError(400, '该身份源未配置邮箱后缀，请输入完整邮箱地址');

  const dn = config.bindDnTemplate.replaceAll('{username}', username);
  const result = await ldapSimpleBind(config.url, dn, password);
  if (!result.ok) {
    await bump(c.env, key, FAIL_WINDOW);
    throw new HttpError(401, result.error || '账号或密码错误');
  }

  const user = await ensureSsoUser(c.env, row, config, email, username.split('@')[0]);
  await c.env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(now(), user.id).run();
  return c.json(await issueSession(c.env, user));
});

export default sso;
