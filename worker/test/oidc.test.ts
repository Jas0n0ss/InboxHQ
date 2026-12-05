import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { claimEmail, claimName, verifyIdToken } from '../src/lib/oidc';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
const jwks = { keys: [{ ...jwk, kid: 'test-key' }] };

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeToken(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'test-key', typ: 'JWT' }) {
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(claims));
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey);
  return `${head}.${body}.${b64url(signature)}`;
}

const now = 1_800_000_000;
const baseClaims = {
  iss: 'https://login.example.com/v2.0',
  aud: 'client-id',
  exp: now + 300,
  nonce: 'nonce-1',
  email: 'Alice@Corp.Example.com',
  name: 'Alice',
};

describe('OIDC ID Token 校验', () => {
  it('验证签名、签发方、受众、有效期与 nonce', async () => {
    const token = makeToken(baseClaims);
    const claims = await verifyIdToken(token, { issuer: 'https://login.example.com/v2.0', audience: 'client-id', jwks, nonce: 'nonce-1', now });
    expect(claims.email).toBe('Alice@Corp.Example.com');
  });

  it('拒绝错误的受众、签发方、nonce 与过期令牌', async () => {
    await expect(verifyIdToken(makeToken(baseClaims), { issuer: 'https://login.example.com/v2.0', audience: 'other', jwks, now })).rejects.toThrow('受众');
    await expect(verifyIdToken(makeToken(baseClaims), { issuer: 'https://evil.example.com', audience: 'client-id', jwks, now })).rejects.toThrow('签发方');
    await expect(verifyIdToken(makeToken(baseClaims), { issuer: 'https://login.example.com/v2.0', audience: 'client-id', jwks, nonce: 'other', now })).rejects.toThrow('nonce');
    await expect(verifyIdToken(makeToken({ ...baseClaims, exp: now - 120 }), { issuer: 'https://login.example.com/v2.0', audience: 'client-id', jwks, now })).rejects.toThrow('过期');
  });

  it('拒绝算法不是 RS256 或签名被改过的令牌', async () => {
    const hs = makeToken(baseClaims, { alg: 'HS256', kid: 'test-key' });
    await expect(verifyIdToken(hs, { issuer: 'https://login.example.com/v2.0', audience: 'client-id', jwks, now })).rejects.toThrow('算法');
    const token = makeToken(baseClaims);
    const tampered = token.replace(/\.([^.]{8})/, '.AAAAAAAA');
    await expect(verifyIdToken(tampered, { issuer: 'https://login.example.com/v2.0', audience: 'client-id', jwks, now })).rejects.toThrow();
  });
});

describe('OIDC 声明映射', () => {
  it('默认只认 email_verified=true 的 email', () => {
    expect(claimEmail({ email: 'A@corp.com', email_verified: true } as never)).toBe('a@corp.com');
    expect(claimEmail({ email: 'a@corp.com', email_verified: 'true' } as never)).toBe('a@corp.com');
    expect(claimEmail({ email: 'a@corp.com' } as never)).toBe('');
    expect(claimEmail({ email: 'a@corp.com', email_verified: false } as never)).toBe('');
    // 用户可能自己改的字段不再默认采用
    expect(claimEmail({ preferred_username: 'b@corp.com' } as never)).toBe('');
  });

  it('管理员指定的其他声明直接采用，指定 email 仍要求已验证', () => {
    expect(claimEmail({ upn: 'c@corp.com' } as never, 'upn')).toBe('c@corp.com');
    expect(claimEmail({ email: 'a@corp.com' } as never, 'email')).toBe('');
  });

  it('没有邮箱时返回空串，姓名有回退', () => {
    expect(claimEmail({ name: 'No Mail' } as never)).toBe('');
    expect(claimName({ name: 'Alice' } as never)).toBe('Alice');
    expect(claimName({ preferred_username: 'alice' } as never)).toBe('alice');
  });
});
