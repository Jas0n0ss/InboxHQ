/**
 * 基于 Web Crypto API 的密码哈希、JWT（HS256）、API Key 哈希与 AES-GCM 加密
 */
import { base64ToBytes, bytesToBase64 } from './util';

const enc = new TextEncoder();
const dec = new TextDecoder();
const PBKDF2_ITER = 100_000; // Workers 允许的上限

function b64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return base64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
}

// ---------------- 密码 ----------------
export async function hashPassword(password: string, iterations = PBKDF2_ITER): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$${iterations}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, iterStr, saltB64, hashB64] = stored.split('$');
  if (algo !== 'pbkdf2' || !iterStr || !saltB64 || !hashB64) return false;
  const hash = await pbkdf2(password, base64ToBytes(saltB64), parseInt(iterStr, 10));
  return timingSafeEqual(hash, base64ToBytes(hashB64));
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

// ---------------- JWT ----------------
export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  tv: number; // token_version
  iat: number;
  exp: number;
  /** mfa = 两步验证的临时票据，不能当会话使用 */
  purpose?: 'mfa';
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signJWT(payload: Omit<JwtPayload, 'iat' | 'exp'>, secret: string, expiresHours: number): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const full: JwtPayload = { ...payload, iat, exp: iat + Math.round(expiresHours * 3600) };
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(full)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${header}.${body}`));
  return `${header}.${body}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyJWT(token: string, secret: string): Promise<JwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64urlDecode(s), enc.encode(`${h}.${p}`));
    if (!ok) return null;
    const header = JSON.parse(dec.decode(b64urlDecode(h)));
    if (header.alg !== 'HS256') return null;
    const payload = JSON.parse(dec.decode(b64urlDecode(p))) as JwtPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------------- API Key ----------------
export async function sha256Hex(input: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateApiKey(): string {
  return `cm_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

// ---------------- AES-GCM（加密存储 AI API Key） ----------------
async function aesKey(secret: string): Promise<CryptoKey> {
  // 改名后仍用旧前缀：换掉它，数据库里已加密的 API Key 都会解不开
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(`cloud-mail:aes:${secret}`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(plain: string, secret: string): Promise<string> {
  if (!plain) return '';
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), enc.encode(plain));
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

export async function decryptSecret(stored: string, secret: string): Promise<string> {
  if (!stored) return '';
  const [v, ivB64, ctB64] = stored.split(':');
  if (v !== 'v1') return '';
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(ivB64) }, await aesKey(secret), base64ToBytes(ctB64));
    return dec.decode(pt);
  } catch {
    return '';
  }
}

export function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}****${key.slice(-4)}`;
}
