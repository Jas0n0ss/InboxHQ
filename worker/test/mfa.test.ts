import { describe, expect, it } from 'vitest';
import { signJWT, verifyJWT } from '../src/lib/crypto';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  otpauthUrl,
  totpAt,
  verifyTotp,
} from '../src/lib/mfa';

const RFC_SECRET = base32Encode(new TextEncoder().encode('12345678901234567890'));

describe('base32', () => {
  it('编码后能解回原字节', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 42]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  it('拒绝非法字符', () => {
    expect(() => base32Decode('0189')).toThrow();
  });
});

describe('TOTP（RFC 6238 测试向量）', () => {
  it('按 30 秒步长生成 6 位验证码', async () => {
    expect(await totpAt(RFC_SECRET, Math.floor(59 / 30))).toBe('287082');
    expect(await totpAt(RFC_SECRET, Math.floor(1111111109 / 30))).toBe('081804');
    expect(await totpAt(RFC_SECRET, Math.floor(20000000000 / 30))).toBe('353130');
  });

  it('接受当前窗口与相邻窗口', async () => {
    const at = 1_700_000_000_000;
    const step = Math.floor(at / 1000 / 30);
    expect(await verifyTotp(RFC_SECRET, await totpAt(RFC_SECRET, step), 0, at)).toBe(step);
    expect(await verifyTotp(RFC_SECRET, await totpAt(RFC_SECRET, step - 1), 0, at)).toBe(step - 1);
  });

  it('拒绝用过的窗口，防止重放', async () => {
    const at = 1_700_000_000_000;
    const step = Math.floor(at / 1000 / 30);
    const code = await totpAt(RFC_SECRET, step);
    expect(await verifyTotp(RFC_SECRET, code, step, at)).toBeNull();
  });

  it('拒绝格式错误或错误的验证码', async () => {
    const at = 1_700_000_000_000;
    expect(await verifyTotp(RFC_SECRET, '12345', 0, at)).toBeNull();
    expect(await verifyTotp(RFC_SECRET, 'abcdef', 0, at)).toBeNull();
    expect(await verifyTotp(RFC_SECRET, '000000', 0, at)).toBeNull();
  });
});

describe('恢复码', () => {
  it('生成 10 个不重复的 xxxx-xxxx 码', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  });

  it('归一化忽略大小写、空格和连字符', () => {
    expect(normalizeRecoveryCode(' abcd-efgh ')).toBe('ABCDEFGH');
  });

  it('哈希对归一化后的值稳定，不同码不同哈希', async () => {
    const a = generateRecoveryCodes(1)[0];
    expect(await hashRecoveryCode(a)).toBe(await hashRecoveryCode(a.toLowerCase().replace('-', ' ')));
    const b = generateRecoveryCodes(1)[0];
    expect(await hashRecoveryCode(a)).not.toBe(await hashRecoveryCode(b));
  });
});

describe('otpauth 与挑战票据', () => {
  it('生成验证器可识别的 otpauth URI', () => {
    const url = otpauthUrl('admin@msfts.org', RFC_SECRET, 'InboxHQ');
    expect(url.startsWith('otpauth://totp/')).toBe(true);
    expect(url).toContain(`secret=${RFC_SECRET}`);
    expect(url).toContain('issuer=InboxHQ');
    expect(url).toContain('period=30');
  });

  it('challenge 票据带 purpose=mfa', async () => {
    const token = await signJWT({ sub: 'u1', email: 'a@b.c', role: 'member', tv: 0, purpose: 'mfa' }, 'x'.repeat(32), 5 / 60);
    const payload = await verifyJWT(token, 'x'.repeat(32));
    expect(payload?.purpose).toBe('mfa');
    expect(payload ? payload.exp - payload.iat : 0).toBe(300);
  });
});
