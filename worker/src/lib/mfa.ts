/**
 * TOTP（RFC 6238）与恢复码。
 * 只依赖 Web Crypto，Workers 与浏览器都能跑；验证码按 30 秒步长、±1 步容错。
 */
import { sha256Hex } from './crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I，避免手抄出错
export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error('无效的 base32 字符');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/** 20 字节随机密钥，base32 编码后给验证器 App */
export function generateTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

async function hmacSha1(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, message));
}

function counterBytes(step: number): Uint8Array {
  const bytes = new Uint8Array(8);
  let value = step;
  for (let i = 7; i >= 0; i--) {
    bytes[i] = value & 255;
    value = Math.floor(value / 256);
  }
  return bytes;
}

/** 第 step 个 30 秒窗口的 6 位验证码 */
export async function totpAt(secret: string, step: number): Promise<string> {
  const digest = await hmacSha1(base32Decode(secret), counterBytes(step));
  const offset = digest[19] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * 校验验证码，允许前后各一个窗口的时钟偏差。
 * 返回命中的 step；已经用过的 step（<= lastUsedStep）不再接受，防重放。
 */
export async function verifyTotp(
  secret: string,
  code: string,
  lastUsedStep = 0,
  atMs = Date.now(),
): Promise<number | null> {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return null;
  const current = Math.floor(atMs / 1000 / TOTP_PERIOD);
  for (const step of [current - 1, current, current + 1]) {
    if (step <= lastUsedStep) continue;
    if (safeEqual(await totpAt(secret, step), normalized)) return step;
  }
  return null;
}

/** 生成 n 个一次性恢复码，格式 xxxxx-xxxxx（50 bit 随机，SHA-256 存储） */
export function generateRecoveryCodes(count = 10): string[] {
  const bytes = crypto.getRandomValues(new Uint8Array(count * 10));
  return Array.from({ length: count }, (_, i) => {
    let raw = '';
    for (let j = 0; j < 10; j++) raw += RECOVERY_ALPHABET[bytes[i * 10 + j] % RECOVERY_ALPHABET.length];
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(normalizeRecoveryCode(code));
}

export function otpauthUrl(email: string, secret: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
