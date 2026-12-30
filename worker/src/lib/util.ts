import type { Address } from '../env';

export const now = () => Date.now();

export function uid(prefix = ''): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const s = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
  return prefix ? `${prefix}_${s}` : s;
}

export function parseJSON<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function normalizeSubject(s: string): string {
  return (s || '')
    .replace(/^\s*((re|fw|fwd|回复|答复|转发)\s*(\[\d+\])?\s*[:：]\s*)+/gi, '')
    .trim()
    .toLowerCase();
}

export function stripMsgId(id?: string | null): string | null {
  if (!id) return null;
  const s = id.trim().replace(/^<|>$/g, '');
  return s || null;
}

export function parseReferences(refs?: string | null): string[] {
  if (!refs) return [];
  const m = refs.match(/<[^>]+>/g);
  if (m) return m.map((x) => x.slice(1, -1));
  return refs.split(/\s+/).filter(Boolean);
}

/** 解析 "Name <a@b.com>, c@d.com" 或数组输入 */
export function parseAddressList(input: unknown): Address[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input
      .map((x) => (typeof x === 'string' ? parseAddressList(x)[0] : x && typeof x === 'object' ? { name: String((x as any).name || ''), address: String((x as any).address || '').trim().toLowerCase() } : null))
      .filter((x): x is Address => !!x && isEmail(x.address));
  }
  const out: Address[] = [];
  for (const part of String(input).split(/[,;，；]/)) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^(.*)<([^>]+)>$/);
    const addr = (m ? m[2] : p).trim();
    const name = (m ? m[1] : '').trim().replace(/^"|"$/g, '');
    if (isEmail(addr)) out.push({ name, address: addr.toLowerCase() });
  }
  return out;
}

export function isEmail(s: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);
}

export function formatAddress(a: Address): string {
  if (!a.name) return a.address;
  const n = /[",<>@]/.test(a.name) ? `"${a.name.replace(/"/g, '\\"')}"` : a.name;
  return `${n} <${a.address}>`;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|pre)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function preview(text: string, len = 280): string {
  return (text || '').replace(/\s+/g, ' ').trim().slice(0, len);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function safeFilename(name: string): string {
  const cleaned = (name || 'file').replace(/[\\/\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '_').trim();
  if (cleaned.length <= 180) return cleaned || 'file';
  // 超长文件名截断时保留扩展名，避免已经打包成 .zip 的附件又被当成危险格式
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 20 ? cleaned.slice(dot) : '';
  return (cleaned.slice(0, 180 - ext.length) + ext) || 'file';
}

/** 只接受标准的 `type/subtype`，避免把换行或参数注入 MIME 头与 R2 元数据 */
export function safeContentType(value: string | null | undefined, fallback = 'application/octet-stream'): string {
  const raw = (value || '').split(';')[0].trim().toLowerCase();
  if (!raw) return fallback;
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(raw) ? raw : fallback;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function domainOf(address: string): string {
  return address.split('@')[1]?.toLowerCase() || '';
}

export function yearMonth(ts = Date.now()): { year: string; month: string } {
  const d = new Date(ts);
  return { year: String(d.getUTCFullYear()), month: String(d.getUTCMonth() + 1).padStart(2, '0') };
}

export function fileKeySafeMsgId(msgId: string): string {
  return msgId.replace(/[^a-zA-Z0-9._@-]/g, '_').slice(0, 200);
}
