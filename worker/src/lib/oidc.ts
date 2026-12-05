/**
 * OIDC 授权码 + PKCE。只依赖 Web Crypto 和 fetch，兼容 Workers。
 * 支持 Azure AD / Entra ID、Google Workspace、Keycloak、Okta、Authentik 等标准 OIDC。
 */
import { base64ToBytes, bytesToBase64 } from './util';

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface OidcConfig {
  discoveryUrl: string;
  clientId: string;
  /** 已加密存储，使用时解密 */
  clientSecret: string;
  scopes: string;
  emailClaim: string;
  autoCreate: boolean;
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export interface IdTokenClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean | string;
  preferred_username?: string;
  upn?: string;
  name?: string;
  given_name?: string;
  [key: string]: unknown;
}

function b64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return base64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return b64url(new Uint8Array(digest));
}

/** 获取 /.well-known/openid-configuration；discoveryUrl 可指向租户专用地址 */
export async function discover(config: Pick<OidcConfig, 'discoveryUrl'>): Promise<Discovery> {
  const res = await fetch(config.discoveryUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`OIDC discovery 失败（HTTP ${res.status}）`);
  const body = (await res.json()) as Partial<Discovery>;
  if (!body.authorization_endpoint || !body.token_endpoint || !body.jwks_uri || !body.issuer) {
    throw new Error('OIDC discovery 文档缺少必要字段');
  }
  return body as Discovery;
}

export function buildAuthorizationUrl(
  discovery: Discovery,
  options: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string; scopes: string },
): string {
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('scope', options.scopes || 'openid profile email');
  url.searchParams.set('state', options.state);
  url.searchParams.set('nonce', options.nonce);
  url.searchParams.set('code_challenge', options.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface IssuedTokens {
  idToken: string;
}

/** 授权码换 ID Token；先尝试 client_secret_post，部分 IdP 只接受 HTTP Basic */
export async function exchangeCode(
  discovery: Discovery,
  config: Pick<OidcConfig, 'clientId' | 'clientSecret'>,
  input: { code: string; redirectUri: string; verifier: string },
): Promise<IssuedTokens> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: config.clientId,
    code_verifier: input.verifier,
  });
  body.set('client_secret', config.clientSecret);

  const post = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  let data = (await post.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
  if (!post.ok && (post.status === 401 || post.status === 400)) {
    // Basic 认证回退（Azure AD 两种都支持）
    const basic = btoa(`${config.clientId}:${config.clientSecret}`);
    const retry = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    data = (await retry.json().catch(() => ({}))) as typeof data;
    if (!retry.ok) throw new Error(`OIDC 换取令牌失败：${data.error_description || data.error || `HTTP ${retry.status}`}`);
  } else if (!post.ok) {
    throw new Error(`OIDC 换取令牌失败：${data.error_description || data.error || `HTTP ${post.status}`}`);
  }
  if (!data.id_token) throw new Error('OIDC 响应缺少 id_token');
  return { idToken: data.id_token };
}

interface Jwk {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
}

/** 校验 RS256 ID Token 的签名、签发方、受众、有效期与 nonce */
export async function verifyIdToken(
  token: string,
  options: { issuer: string; audience: string; jwks: { keys: Jwk[] }; nonce?: string; now?: number },
): Promise<IdTokenClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('ID Token 格式不正确');
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = JSON.parse(dec.decode(b64urlDecode(headerPart))) as { alg?: string; kid?: string };
  if (header.alg !== 'RS256') throw new Error(`不支持的 ID Token 算法：${header.alg || '空'}`);
  const key = options.jwks.keys.find((item) => item.kid === header.kid) ?? options.jwks.keys[0];
  if (!key || key.kty !== 'RSA' || !key.n || !key.e) throw new Error('找不到匹配的 OIDC 公钥');

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: key.n, e: key.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    b64urlDecode(signaturePart),
    enc.encode(`${headerPart}.${payloadPart}`),
  );
  if (!ok) throw new Error('ID Token 签名校验失败');

  const claims = JSON.parse(dec.decode(b64urlDecode(payloadPart))) as IdTokenClaims;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (claims.iss !== options.issuer) throw new Error(`ID Token 签发方不匹配：${claims.iss || '空'}`);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(options.audience)) throw new Error('ID Token 受众不匹配');
  if (!claims.exp || claims.exp < now - 60) throw new Error('ID Token 已过期');
  if (options.nonce && claims.nonce !== options.nonce) throw new Error('ID Token nonce 不匹配');
  return claims;
}

/**
 * 只认可信的邮箱：email 必须带 email_verified=true；管理员在配置里指定的其他字段（如 Entra ID 的 upn）由身份源管控，直接采用。
 * preferred_username 这类用户可能自己改的字段不再默认采用。
 */
export function claimEmail(claims: IdTokenClaims, configured?: string): string {
  const key = configured?.trim() || 'email';
  const value = claims[key];
  if (typeof value !== 'string' || !value.includes('@')) return '';
  if (key === 'email' && claims.email_verified !== true && claims.email_verified !== 'true') return '';
  return value.trim().toLowerCase();
}

export function claimName(claims: IdTokenClaims): string {
  const value = claims.name || claims.given_name || claims.preferred_username || claims.email;
  return typeof value === 'string' ? value.trim().slice(0, 80) : '';
}

export { randomToken };
