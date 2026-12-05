/**
 * 极简 LDAP 客户端：只做 LDAPS/STARTTLS 之外的「简单绑定」。
 * 用 Bind DN 模板（如 uid={username},ou=people,dc=example,dc=com），
 * 适合 AD 的 UPN 绑定与 OpenLDAP 的 uid 绑定；不做目录搜索。
 */
import { connect } from 'cloudflare:sockets';

export interface LdapConfig {
  url: string;
  /** 例如 uid={username},ou=people,dc=example,dc=com 或 {username}@corp.example.com */
  bindDnTemplate: string;
  /** 用户名不含 @ 时补这个邮箱后缀；为空则必须输入完整邮箱 */
  emailDomain: string;
  autoCreate: boolean;
}

function encodeLength(length: number): number[] {
  if (length < 128) return [length];
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return [0x80 | bytes.length, ...bytes];
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function tlv(tag: number, content: Uint8Array): Uint8Array {
  const head = [tag, ...encodeLength(content.length)];
  return concat(new Uint8Array(head), content);
}

function integer(value: number): Uint8Array {
  const bytes: number[] = [];
  let n = value;
  do {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  } while (n > 0);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(0x02, new Uint8Array(bytes));
}

function octet(value: string): Uint8Array {
  return tlv(0x04, new TextEncoder().encode(value));
}

/** LDAPMessage { messageID, BindRequest(version=3, name, simple password) } */
export function encodeBindRequest(messageId: number, dn: string, password: string): Uint8Array {
  const bind = tlv(0x60, concat(integer(3), octet(dn), tlv(0x80, new TextEncoder().encode(password))));
  return tlv(0x30, concat(integer(messageId), bind));
}

interface Tlv {
  tag: number;
  valueStart: number;
  valueEnd: number;
  end: number;
}

export function parseTlv(data: Uint8Array, offset: number): Tlv {
  const tag = data[offset];
  if (tag === undefined) throw new Error('数据不完整');
  let cursor = offset + 1;
  let length = data[cursor++];
  if (length === undefined) throw new Error('数据不完整');
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) {
      const byte = data[cursor++];
      if (byte === undefined) throw new Error('数据不完整');
      length = length * 256 + byte;
    }
  }
  return { tag, valueStart: cursor, valueEnd: cursor + length, end: cursor + length };
}

/** 从 SearchResult / BindResponse 里取出 resultCode */
export function parseBindResult(data: Uint8Array): number | null {
  try {
    const message = parseTlv(data, 0);
    let offset = message.valueStart;
    while (offset < message.valueEnd) {
      const node = parseTlv(data, offset);
      if (node.tag === 0x61) {
        let inner = node.valueStart;
        while (inner < node.valueEnd) {
          const child = parseTlv(data, inner);
          if (child.tag === 0x0a) {
            let code = 0;
            for (let i = child.valueStart; i < child.valueEnd; i++) code = code * 256 + data[i];
            return code;
          }
          inner = child.end;
        }
      }
      offset = node.end;
    }
  } catch {
    return null;
  }
  return null;
}

function messageLength(buffer: Uint8Array): number | null {
  try {
    const head = parseTlv(buffer, 0);
    return buffer.length >= head.end ? head.end : null;
  } catch {
    return null;
  }
}

function readMessage(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接超时')), timeoutMs);
    let buffer: Uint8Array = new Uint8Array(0);
    (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('连接已被关闭');
        buffer = concat(buffer, value ?? new Uint8Array());
        const total = messageLength(buffer);
        if (total !== null) {
          clearTimeout(timer);
          resolve(new Uint8Array(buffer.slice(0, total)));
          return;
        }
      }
    })().catch((error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export interface LdapBindResult {
  ok: boolean;
  resultCode: number | null;
  error?: string;
}

/** 简单绑定；只支持 ldaps:// 与 ldap://（内网明文） */
export async function ldapSimpleBind(url: string, dn: string, password: string, timeoutMs = 8_000): Promise<LdapBindResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, resultCode: null, error: 'LDAP 地址格式不正确' };
  }
  if (parsed.protocol !== 'ldaps:' && parsed.protocol !== 'ldap:') {
    return { ok: false, resultCode: null, error: 'LDAP 地址必须以 ldap:// 或 ldaps:// 开头' };
  }
  const port = Number(parsed.port) || (parsed.protocol === 'ldaps:' ? 636 : 389);
  const socket = connect(
    { hostname: parsed.hostname, port },
    { secureTransport: parsed.protocol === 'ldaps:' ? 'on' : 'off', allowHalfOpen: false },
  );
  try {
    const writer = socket.writable.getWriter();
    await writer.write(encodeBindRequest(1, dn, password));
    // 不要提前 close 写端：allowHalfOpen=false 时可能连读端一起关掉，收不到 BindResponse
    const reader = socket.readable.getReader();
    const data = await readMessage(reader, timeoutMs);
    const resultCode = parseBindResult(data);
    if (resultCode === 0) return { ok: true, resultCode };
    return {
      ok: false,
      resultCode,
      error: resultCode === 49 ? '账号或密码错误' : `LDAP 返回错误码 ${resultCode ?? '未知'}`,
    };
  } catch (e) {
    return { ok: false, resultCode: null, error: `LDAP 连接失败：${(e as Error).message}` };
  } finally {
    socket.close().catch(() => {});
  }
}

/** 只检查 TCP/TLS 与匿名绑定：0 = 允许匿名，49 = 连接正常但需要凭据 */
export async function ldapReachable(url: string): Promise<{ ok: boolean; detail: string }> {
  const result = await ldapSimpleBind(url, '', '');
  if (result.ok) return { ok: true, detail: '连接成功（允许匿名绑定）' };
  if (result.resultCode === 49) return { ok: true, detail: '连接成功（需要凭据）' };
  return { ok: false, detail: result.error || '连接失败' };
}
