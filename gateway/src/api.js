import { createHash } from 'node:crypto';
/**
 * 调用 InboxHQ Worker 的 /api/sync 接口。每个登录会话持有自己的 API Key。
 */
// CLOUD_MAIL_URL 是改名前的变量名，继续兼容
const BASE = (process.env.INBOXHQ_URL || process.env.CLOUD_MAIL_URL || 'http://localhost:8787').replace(/\/+$/, '');
const UA = 'InboxHQ-Gateway/1.0';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const stateCache = new Map();

export class Api {
  constructor(key) {
    this.key = key;
  }

  async req(method, path, body, raw = false) {
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        'X-API-Key': this.key,
        'User-Agent': UA,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch {
        /* 非 JSON */
      }
      throw new ApiError(res.status, msg);
    }
    if (raw) return Buffer.from(await res.arrayBuffer());
    return res.json();
  }

  /** 校验 API Key，返回账号邮箱 */
  async me() {
    const r = await this.req('GET', '/auth/me');
    return r.user || r;
  }

  folders() {
    return this.req('GET', '/sync/folders');
  }

  messages(folder) {
    return this.req('GET', `/sync/folders/${encodeURIComponent(folder)}/messages`);
  }

  raw(id) {
    return this.req('GET', `/sync/messages/${encodeURIComponent(id)}/raw`, null, true);
  }

  /** 批量取原文，返回 Map<id, Buffer>。响应帧格式见 Worker 的 POST /sync/messages/raw */
  async rawBatch(ids) {
    const buf = await this.req('POST', '/sync/messages/raw', { ids }, true);
    const out = new Map();
    let off = 0;
    while (off < buf.length) {
      const nl = buf.indexOf(10, off);
      if (nl < 0) break;
      const [id, len] = buf.subarray(off, nl).toString('latin1').split(' ');
      const start = nl + 1;
      const end = start + Number(len);
      out.set(id, buf.subarray(start, end));
      off = end;
    }
    return out;
  }

  /** 变化标记：同一账号的多个连接 2 秒内共用一次请求 */
  state() {
    const hit = stateCache.get(this.key);
    if (hit && Date.now() - hit.at < 2000) return hit.p;
    const p = this.req('GET', '/sync/state').then((r) => r.state);
    stateCache.set(this.key, { at: Date.now(), p });
    p.catch(() => stateCache.delete(this.key));
    if (stateCache.size > 1000) stateCache.clear();
    return p;
  }

  flags(ids, patch) {
    return this.req('POST', '/sync/flags', { ids, ...patch });
  }

  move(ids, folder) {
    return this.req('POST', '/sync/move', { ids, folder });
  }

  expunge(ids, folder) {
    return this.req('POST', '/sync/expunge', { ids, folder });
  }

  append(folder, raw, seen) {
    return this.req('POST', '/sync/append', { folder, raw: raw.toString('base64'), seen });
  }

  send(raw, mailFrom, rcptTo) {
    return this.req('POST', '/sync/send', { raw: raw.toString('base64'), mailFrom, rcptTo });
  }
}

/**
 * 登录校验：用户名必须是账号邮箱，密码是该账号的 API Key。
 * 连续失败的 IP 暂时拒绝，防止暴力破解。
 */
const failures = new Map();

// 登录结果缓存 10 分钟：Outlook 等客户端会同时开多个连接、频繁重连，不必每次都向 Worker 校验
const AUTH_TTL = 10 * 60_000;
const authCache = new Map();

export async function authenticate(username, password, ip) {
  const cacheKey = createHash('sha256').update(`${String(username).trim().toLowerCase()}\0${password}`).digest('hex');
  const cached = authCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) return { api: new Api(password), email: cached.email };
  const who = `user=${JSON.stringify(String(username || ''))} ip=${ip}`;
  const f = failures.get(ip);
  if (f && f.count >= 5 && Date.now() - f.at < 15 * 60_000) {
    console.warn(`[auth] locked out ${who}`);
    throw new ApiError(429, '登录失败次数过多，请 15 分钟后再试');
  }
  // 只记录原因，不记录密码
  const fail = (reason) => {
    const cur = failures.get(ip) || { count: 0, at: 0 };
    failures.set(ip, { count: cur.count + 1, at: Date.now() });
    console.warn(`[auth] failed ${who}: ${reason} (${cur.count + 1}/5)`);
    return null;
  };
  if (!username || !password) return fail('empty username or password');
  if (!password.startsWith('cm_')) return fail(`password is not a client password (cm_...), length ${password.length}`);
  const api = new Api(password);
  let me;
  try {
    me = await api.me();
  } catch (e) {
    if (e.status === 401) return fail('client password rejected by InboxHQ (revoked or mistyped)');
    console.error(`[auth] error ${who}: HTTP ${e.status || ''} ${e.message}`);
    throw e;
  }
  if (!me?.email || me.email.toLowerCase() !== String(username).trim().toLowerCase()) return fail(`password belongs to ${me?.email || 'unknown'}, not the username`);
  failures.delete(ip);
  authCache.set(cacheKey, { email: me.email, exp: Date.now() + AUTH_TTL });
  console.log(`[auth] ok ${who}`);
  return { api, email: me.email };
}
