/**
 * IMAP4rev1 服务端（RFC 3501），附带 IDLE、UIDPLUS、MOVE、SPECIAL-USE、NAMESPACE、ID、LITERAL+、SASL-IR。
 *
 * 不保存任何邮件数据：每个命令都通过 Api 调用 Worker 的 /api/sync 接口。
 * 文件夹、UID、已读、星标都以服务器为准；\Deleted 只在当前会话内有效，EXPUNGE 时才真正删除。
 */
import net from 'node:net';
import tls from 'node:tls';
import { authenticate } from '../api.js';
import { bodystructure, envelope, istr, joinParts, listParts, MimeMessage } from './mime.js';
import { FOLDERS, SPECIAL, tokenize, str, folderName, seqSet, uidSetString, imapDate, parseSearchDate, Bad, No } from './protocol.js';

const CAPS = 'IMAP4rev1 LITERAL+ SASL-IR AUTH=PLAIN IDLE UIDPLUS MOVE NAMESPACE ID ENABLE UNSELECT SPECIAL-USE CHILDREN';
const IDLE_POLL_MS = Number(process.env.IMAP_IDLE_POLL_MS || 5_000);
const AUTOLOGOUT_MS = 30 * 60_000;
const MAX_LITERAL = 50 * 1024 * 1024;

// ---------------- 原文缓存（全局 LRU，按字节计） ----------------

const CACHE_LIMIT = Number(process.env.IMAP_CACHE_MB || 128) * 1024 * 1024;
const cache = new Map();
let cacheBytes = 0;

const inflight = new Map();

async function loadMessage(session, m) {
  const [p] = loadMany(session, [m]);
  return p;
}

/**
 * 按顺序产出一批邮件的原文。未缓存的邮件每 BATCH 封合并成一次批量请求，
 * 同时最多 PIPELINE 个批次在途：前一批在发送给客户端时，后面几批已经在下载。
 */
const BATCH = Math.max(1, Number(process.env.IMAP_FETCH_BATCH || 25));
const PIPELINE = Math.max(1, Number(process.env.IMAP_FETCH_CONCURRENCY || 4));

function cacheKey(session, m) {
  return `${session.email}:${m.id}:${m.uid}`;
}

function remember(key, raw) {
  const msg = new MimeMessage(raw);
  cache.set(key, msg);
  cacheBytes += msg.size;
  while (cacheBytes > CACHE_LIMIT && cache.size > 1) {
    const [k, v] = cache.entries().next().value;
    cache.delete(k);
    cacheBytes -= v.size;
  }
  return msg;
}

/** 批量下载（只下载未缓存且不在途的邮件），返回每封邮件的 Promise<MimeMessage> */
function loadMany(session, msgs) {
  const need = [];
  const result = msgs.map((m) => {
    const key = cacheKey(session, m);
    const hit = cache.get(key);
    if (hit) return Promise.resolve(hit);
    if (inflight.has(key)) return inflight.get(key);
    let resolve, reject;
    const p = new Promise((a, b) => ((resolve = a), (reject = b)));
    p.catch(() => {});
    inflight.set(key, p);
    need.push({ m, key, resolve, reject });
    return p;
  });
  if (need.length) {
    session.api
      .rawBatch(need.map((x) => x.m.id))
      .then((map) => {
        for (const x of need) {
          inflight.delete(x.key);
          const raw = map.get(x.m.id);
          if (raw) x.resolve(remember(x.key, raw));
          else x.reject(new Error(`message ${x.m.id} not found`));
        }
      })
      .catch((e) => {
        for (const x of need) {
          inflight.delete(x.key);
          x.reject(e);
        }
      });
  }
  return result;
}

async function* loadInOrder(session, list) {
  const batches = [];
  for (let i = 0; i < list.length; i += BATCH) batches.push(list.slice(i, i + BATCH));
  const started = [];
  const start = (i) => {
    if (i < batches.length && !started[i]) started[i] = loadMany(session, batches[i].map((x) => x.m));
  };
  for (let i = 0; i < PIPELINE; i++) start(i);
  for (let i = 0; i < batches.length; i++) {
    start(i);
    const msgs = await Promise.all(started[i]);
    start(i + PIPELINE);
    for (let j = 0; j < batches[i].length; j++) yield { ...batches[i][j], msg: msgs[j] };
    started[i] = null;
  }
}

/** 选中文件夹后在后台预取最新的若干封，客户端随后的 FETCH 直接命中缓存 */
const PREFETCH = Number(process.env.IMAP_PREFETCH ?? 50);
function prefetch(session, msgs) {
  if (!PREFETCH || !msgs.length) return;
  const recent = msgs.slice(-PREFETCH).reverse();
  for (let i = 0; i < recent.length; i += BATCH) loadMany(session, recent.slice(i, i + BATCH));
}

// ---------------- 命令解析 ----------------

// ---------------- 会话 ----------------

class Session {
  constructor(socket, secure) {
    this.socket = socket;
    this.secure = secure;
    this.ip = socket.remoteAddress || '';
    this.buf = Buffer.alloc(0);
    this.chunks = [];
    this.literalNeed = 0;
    this.state = 'notauth';
    this.api = null;
    this.email = null;
    this.sel = null;
    this.idle = null;
    this.queue = Promise.resolve();
    this.saslTag = null;
    this.touch();

    socket.on('data', (d) => this.onData(d));
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
    this.send(`* OK [CAPABILITY ${CAPS}] InboxHQ IMAP ready`);
  }

  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.send('* BYE Autologout; idle for too long');
      this.socket.end();
    }, AUTOLOGOUT_MS);
  }

  close() {
    clearTimeout(this.timer);
    if (this.idle) clearInterval(this.idle.timer);
    this.idle = null;
  }

  send(line) {
    if (!this.socket.destroyed) this.socket.write(Buffer.isBuffer(line) ? line : line + '\r\n');
  }

  sendParts(parts) {
    this.send(Buffer.concat([joinParts(parts), Buffer.from('\r\n')]));
  }

  // ---------- 读取：行 + literal ----------

  onData(data) {
    this.buf = Buffer.concat([this.buf, data]);
    this.touch();
    for (;;) {
      if (this.literalNeed > 0) {
        if (this.buf.length < this.literalNeed) return;
        this.chunks.push(this.buf.subarray(0, this.literalNeed));
        this.buf = this.buf.subarray(this.literalNeed);
        this.literalNeed = 0;
        continue;
      }
      const nl = this.buf.indexOf(10);
      if (nl < 0) {
        if (this.buf.length > 64 * 1024) {
          this.send('* BAD Line too long');
          this.buf = Buffer.alloc(0);
        }
        return;
      }
      let line = this.buf.subarray(0, nl).toString('utf8');
      this.buf = this.buf.subarray(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      // IDLE 中只接受 DONE；SASL 续行
      if (this.idle && !this.chunks.length) {
        if (line.trim().toUpperCase() === 'DONE') this.stopIdle();
        continue;
      }
      if (this.saslTag && !this.chunks.length) {
        const tag = this.saslTag;
        this.saslTag = null;
        this.enqueue(() => this.saslPlain(tag, line.trim()));
        continue;
      }

      const m = line.match(/\{(\d+)(\+)?\}$/);
      if (m) {
        const n = Number(m[1]);
        if (n > MAX_LITERAL) {
          this.send('* BAD Literal too large');
          this.chunks = [];
          this.socket.end();
          return;
        }
        this.chunks.push(line.slice(0, m.index));
        this.literalNeed = n;
        if (!m[2]) this.send('+ Ready for literal data');
        if (n === 0) this.chunks.push(Buffer.alloc(0));
        continue;
      }
      this.chunks.push(line);
      const chunks = this.chunks;
      this.chunks = [];
      this.enqueue(() => this.dispatch(chunks));
    }
  }

  enqueue(fn) {
    this.queue = this.queue.then(fn).catch((e) => {
      console.error('[imap]', e);
    });
  }

  async dispatch(chunks) {
    const toks = tokenize(chunks);
    if (!toks.length) return;
    const tag = str(toks[0]);
    let cmd = str(toks[1] || '').toUpperCase();
    let args = toks.slice(2);
    let uid = false;
    if (cmd === 'UID') {
      uid = true;
      cmd = str(args[0] || '').toUpperCase();
      args = args.slice(1);
    }
    try {
      await this.run(tag, cmd, args, uid);
    } catch (e) {
      if (e instanceof Bad) this.send(`${tag} BAD ${e.message}`);
      else if (e instanceof No) this.send(`${tag} NO ${e.code ? `[${e.code}] ` : ''}${e.message}`);
      else {
        console.error('[imap]', cmd, e);
        const code = e.status === 401 ? '[AUTHORIZATIONFAILED] ' : e.status >= 500 || !e.status ? '[UNAVAILABLE] ' : '';
        this.send(`${tag} NO ${code}${e.message || 'Server error'}`);
      }
    }
  }

  need(state) {
    if (state === 'auth' && this.state === 'notauth') throw new Bad('Not authenticated');
    if (state === 'selected' && this.state !== 'selected') throw new Bad('No mailbox selected');
  }

  async run(tag, cmd, args, uid) {
    switch (cmd) {
      case 'CAPABILITY':
        this.send(`* CAPABILITY ${CAPS}`);
        return this.send(`${tag} OK CAPABILITY completed`);
      case 'NOOP':
      case 'CHECK':
        if (this.state === 'selected') await this.refreshIfChanged(true);
        return this.send(`${tag} OK ${cmd} completed`);
      case 'LOGOUT':
        this.send('* BYE InboxHQ IMAP logging out');
        this.send(`${tag} OK LOGOUT completed`);
        return this.socket.end();
      case 'ID':
        this.send('* ID ("name" "InboxHQ" "vendor" "InboxHQ")');
        return this.send(`${tag} OK ID completed`);
      case 'LOGIN':
        return this.login(tag, str(args[0]), str(args[1]));
      case 'AUTHENTICATE': {
        if (str(args[0]).toUpperCase() !== 'PLAIN') throw new No('Unsupported mechanism');
        if (args[1] !== undefined) return this.saslPlain(tag, str(args[1]));
        this.saslTag = tag;
        return this.send('+ ');
      }
      case 'STARTTLS':
        throw new Bad('Use implicit TLS on port 993');
    }

    this.need('auth');
    switch (cmd) {
      case 'NAMESPACE':
        this.send('* NAMESPACE (("" "/")) NIL NIL');
        return this.send(`${tag} OK NAMESPACE completed`);
      case 'ENABLE':
        this.send('* ENABLED');
        return this.send(`${tag} OK ENABLE completed`);
      case 'LIST':
      case 'LSUB':
      case 'XLIST':
        return this.list(tag, cmd, args);
      case 'STATUS':
        return this.status(tag, args);
      case 'SELECT':
      case 'EXAMINE':
        return this.select(tag, args, cmd === 'EXAMINE');
      case 'CREATE':
      case 'DELETE':
      case 'RENAME':
        throw new No('Folders are fixed in InboxHQ', 'CANNOT');
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
        return this.send(`${tag} OK ${cmd} completed`);
      case 'APPEND':
        return this.append(tag, args);
      case 'IDLE':
        return this.startIdle(tag);
    }

    this.need('selected');
    switch (cmd) {
      case 'CLOSE':
        if (!this.sel.readOnly) await this.expunge(null, false);
        this.sel = null;
        this.state = 'auth';
        return this.send(`${tag} OK CLOSE completed`);
      case 'UNSELECT':
        this.sel = null;
        this.state = 'auth';
        return this.send(`${tag} OK UNSELECT completed`);
      case 'EXPUNGE':
        await this.expunge(uid ? str(args[0]) : null, true);
        return this.send(`${tag} OK EXPUNGE completed`);
      case 'FETCH':
        return this.fetch(tag, args, uid);
      case 'STORE':
        return this.store(tag, args, uid);
      case 'SEARCH':
        return this.search(tag, args, uid);
      case 'COPY':
      case 'MOVE':
        return this.copyMove(tag, args, uid, cmd === 'MOVE');
    }
    throw new Bad(`Unknown command ${cmd}`);
  }

  // ---------- 登录 ----------

  async login(tag, user, pass) {
    if (this.state !== 'notauth') throw new Bad('Already authenticated');
    const r = await authenticate(user, pass, this.ip);
    if (!r) throw new No('Invalid credentials: use your email address and a InboxHQ API key as the password', 'AUTHENTICATIONFAILED');
    this.api = r.api;
    this.email = r.email;
    this.state = 'auth';
    this.send(`${tag} OK [CAPABILITY ${CAPS}] Logged in`);
  }

  async saslPlain(tag, b64) {
    try {
      if (b64 === '*') throw new Bad('Authentication cancelled');
      const parts = Buffer.from(b64, 'base64').toString('utf8').split('\0');
      await this.login(tag, parts[1], parts[2]);
    } catch (e) {
      if (e instanceof Bad) this.send(`${tag} BAD ${e.message}`);
      else if (e instanceof No) this.send(`${tag} NO [${e.code}] ${e.message}`);
      else this.send(`${tag} NO ${e.message}`);
    }
  }

  // ---------- 文件夹 ----------

  async list(tag, cmd, args) {
    const ref = str(args[0]);
    const pat = str(args[1]);
    if (pat === '') {
      this.send(`* ${cmd === 'LSUB' ? 'LSUB' : 'LIST'} (\\Noselect) "/" ""`);
      return this.send(`${tag} OK ${cmd} completed`);
    }
    const re = new RegExp(
      '^' +
        (ref + pat)
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/%/g, '[^/]*') +
        '$',
      'i',
    );
    for (const f of FOLDERS) {
      if (!re.test(f)) continue;
      const attrs = ['\\HasNoChildren'];
      if (SPECIAL[f]) attrs.push(SPECIAL[f]);
      this.send(`* ${cmd === 'LSUB' ? 'LSUB' : 'LIST'} (${attrs.join(' ')}) "/" "${f}"`);
    }
    this.send(`${tag} OK ${cmd} completed`);
  }

  async status(tag, args) {
    const f = folderName(args[0]);
    if (!f) throw new No('Mailbox does not exist', 'NONEXISTENT');
    const items = (Array.isArray(args[1]) ? args[1] : []).map((x) => str(x).toUpperCase());
    const { folders } = await this.folderInfo();
    const info = folders.find((x) => x.name === f);
    const out = [];
    for (const it of items) {
      if (it === 'MESSAGES') out.push(`MESSAGES ${info.total}`);
      else if (it === 'UNSEEN') out.push(`UNSEEN ${info.unseen}`);
      else if (it === 'RECENT') out.push('RECENT 0');
      else if (it === 'UIDNEXT') out.push(`UIDNEXT ${info.uidNext}`);
      else if (it === 'UIDVALIDITY') out.push(`UIDVALIDITY ${info.uidValidity}`);
    }
    this.send(`* STATUS "${f}" (${out.join(' ')})`);
    this.send(`${tag} OK STATUS completed`);
  }

  /** 客户端通常连发多个 STATUS，3 秒内共用一次文件夹统计请求 */
  folderInfo() {
    const now = Date.now();
    if (!this._folders || now - this._folders.at > 3000) {
      this._folders = { at: now, p: this.api.folders() };
      this._folders.p.catch(() => (this._folders = null));
    }
    return this._folders.p;
  }

  async loadList(folder) {
    const { messages } = await this.api.messages(folder);
    return messages.map((m) => ({ ...m }));
  }

  async select(tag, args, readOnly) {
    const f = folderName(args[0]);
    this.sel = null;
    this.state = 'auth';
    if (!f) throw new No('Mailbox does not exist', 'NONEXISTENT');
    const [state, msgs, { folders }] = await Promise.all([this.api.state().catch(() => null), this.loadList(f), this.folderInfo()]);
    const info = folders.find((x) => x.name === f);
    this.sel = { folder: f, readOnly, msgs, deleted: new Set(), moved: new Set(), state };
    prefetch(this, msgs);
    this.state = 'selected';
    this.send('* FLAGS (\\Seen \\Flagged \\Deleted \\Draft \\Answered)');
    this.send(`* OK [PERMANENTFLAGS (\\Seen \\Flagged \\Deleted)] Limited`);
    this.send(`* ${msgs.length} EXISTS`);
    this.send('* 0 RECENT');
    const firstUnseen = msgs.findIndex((m) => !m.seen);
    if (firstUnseen >= 0) this.send(`* OK [UNSEEN ${firstUnseen + 1}] First unseen`);
    this.send(`* OK [UIDVALIDITY ${info.uidValidity}] UIDs valid`);
    this.send(`* OK [UIDNEXT ${info.uidNext}] Predicted next UID`);
    this.send(`${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${readOnly ? 'EXAMINE' : 'SELECT'} completed`);
  }

  flagsOf(m) {
    const f = [];
    if (m.seen) f.push('\\Seen');
    if (m.flagged) f.push('\\Flagged');
    if (m.draft) f.push('\\Draft');
    if (this.sel?.deleted.has(m.uid)) f.push('\\Deleted');
    return `(${f.join(' ')})`;
  }

  /** 与服务器同步：报告被删除、新增、标记变化的邮件 */
  /** 先问一次变化标记，没变就不用重新拉取列表 */
  async refreshIfChanged(report) {
    if (!this.sel) return;
    const state = await this.api.state().catch(() => null);
    if (state && state === this.sel.state) return;
    await this.refresh(report);
    if (this.sel) this.sel.state = state;
  }

  async refresh(report) {
    if (!this.sel) return;
    const fresh = await this.loadList(this.sel.folder);
    const byUid = new Map(fresh.map((m) => [m.uid, m]));
    const cur = this.sel.msgs;
    // 删除：倒序发送 EXPUNGE，序号不受前面删除影响
    for (let i = cur.length - 1; i >= 0; i--) {
      if (!byUid.has(cur[i].uid)) {
        if (report) this.send(`* ${i + 1} EXPUNGE`);
        this.sel.deleted.delete(cur[i].uid);
        cur.splice(i, 1);
      }
    }
    // 标记变化
    cur.forEach((m, i) => {
      const n = byUid.get(m.uid);
      if (n.seen !== m.seen || n.flagged !== m.flagged) {
        m.seen = n.seen;
        m.flagged = n.flagged;
        if (report) this.send(`* ${i + 1} FETCH (UID ${m.uid} FLAGS ${this.flagsOf(m)})`);
      }
    });
    // 新邮件（UID 一定比现有的大）
    const known = new Set(cur.map((m) => m.uid));
    const added = fresh.filter((m) => !known.has(m.uid));
    if (added.length) {
      prefetch(this, added);
      cur.push(...added);
      cur.sort((a, b) => a.uid - b.uid);
      if (report) this.send(`* ${cur.length} EXISTS`);
    }
  }

  // ---------- 取信 ----------

  /** 选出序号集合 / UID 集合对应的邮件，返回 [{m, seq}] */
  pick(spec, uid) {
    const msgs = this.sel.msgs;
    if (!msgs.length) return [];
    const max = uid ? msgs[msgs.length - 1].uid : msgs.length;
    const hit = seqSet(spec, max);
    const out = [];
    msgs.forEach((m, i) => {
      if (uid ? hit(m.uid) : hit(i + 1)) out.push({ m, seq: i + 1 });
    });
    // UID 范围 n:* 在 n 大于最大 UID 时也要返回最后一封
    if (uid && !out.length && /\*/.test(String(spec))) out.push({ m: msgs[msgs.length - 1], seq: msgs.length });
    return out;
  }

  parseFetchItems(t) {
    let items = Array.isArray(t) ? t.map(str) : [str(t)];
    const macro = { ALL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'], FAST: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE'], FULL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY'] };
    if (items.length === 1 && macro[items[0].toUpperCase()]) items = macro[items[0].toUpperCase()];
    return items.map((raw) => {
      const up = raw.toUpperCase();
      const m = raw.match(/^(BODY\.PEEK|BODY|BINARY\.PEEK|BINARY)\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?$/i);
      if (!m) return { name: up };
      const sec = m[2];
      const sm = sec.match(/^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\((.*)\))?$/i);
      if (!sm) throw new Bad('Invalid section');
      return {
        name: 'SECTION',
        peek: /PEEK/i.test(m[1]),
        label: m[1].toUpperCase().replace('.PEEK', ''),
        path: sm[1] ? sm[1].split('.').map(Number) : [],
        spec: (sm[2] || '').toUpperCase(),
        fields: sm[3] ? sm[3].trim().split(/\s+/).map((x) => x.replace(/^"|"$/g, '')) : [],
        section: sec.toUpperCase(),
        start: m[3] !== undefined ? Number(m[3]) : null,
        len: m[4] !== undefined ? Number(m[4]) : null,
      };
    });
  }

  async fetch(tag, args, uid) {
    const list = this.pick(str(args[0]), uid);
    const items = this.parseFetchItems(args[1]);
    const needRaw = items.some((it) => ['ENVELOPE', 'BODYSTRUCTURE', 'BODY', 'RFC822', 'RFC822.HEADER', 'RFC822.TEXT', 'SECTION'].includes(it.name));
    const setsSeen = !this.sel.readOnly && items.some((it) => (it.name === 'SECTION' && !it.peek) || it.name === 'RFC822' || it.name === 'RFC822.TEXT');
    const markSeen = [];

    const rows = needRaw ? loadInOrder(this, list) : list.map((x) => ({ ...x, msg: null }));
    for await (const { m, seq, msg } of rows) {
      if (setsSeen && !m.seen) {
        m.seen = true;
        markSeen.push(m.id);
      }
      const parts = [`* ${seq} FETCH (`];
      const add = (...p) => {
        if (parts.length > 1) parts.push(' ');
        parts.push(...p);
      };
      if (uid || items.some((it) => it.name === 'UID')) add(`UID ${m.uid}`);
      for (const it of items) {
        switch (it.name) {
          case 'UID':
            break;
          case 'FLAGS':
            add(`FLAGS ${this.flagsOf(m)}`);
            break;
          case 'INTERNALDATE':
            add(`INTERNALDATE "${imapDate(m.date)}"`);
            break;
          case 'RFC822.SIZE':
            add(`RFC822.SIZE ${msg ? msg.size : m.size}`);
            break;
          case 'ENVELOPE':
            add('ENVELOPE ', ...listParts(envelope(msg)));
            break;
          case 'BODYSTRUCTURE':
            add('BODYSTRUCTURE ', ...bodystructure(msg, true));
            break;
          case 'BODY':
            add('BODY ', ...bodystructure(msg, false));
            break;
          case 'RFC822':
            add('RFC822 ', { literal: msg.raw });
            break;
          case 'RFC822.HEADER':
            add('RFC822.HEADER ', { literal: msg.section([], 'HEADER') });
            break;
          case 'RFC822.TEXT':
            add('RFC822.TEXT ', { literal: msg.section([], 'TEXT') });
            break;
          case 'SECTION': {
            let data = msg.section(it.path, it.spec, it.fields);
            let label = `${it.label}[${it.section}]`;
            if (it.start !== null) {
              data = data.subarray(it.start, it.len !== null ? it.start + it.len : undefined);
              label += `<${it.start}>`;
            }
            add(`${label} `, { literal: data });
            break;
          }
          case 'MODSEQ':
            break;
          default:
            throw new Bad(`Unsupported FETCH item ${it.name}`);
        }
      }
      if (setsSeen && markSeen.includes(m.id) && !items.some((it) => it.name === 'FLAGS')) add(`FLAGS ${this.flagsOf(m)}`);
      parts.push(')');
      this.sendParts(parts);
    }
    if (markSeen.length) await this.api.flags(markSeen, { seen: true });
    this.send(`${tag} OK FETCH completed`);
  }

  // ---------- 标记 ----------

  async store(tag, args, uid) {
    if (this.sel.readOnly) throw new No('Mailbox is read-only');
    const list = this.pick(str(args[0]), uid);
    const op = str(args[1]).toUpperCase();
    const silent = op.endsWith('.SILENT');
    const mode = op.startsWith('+') ? 'add' : op.startsWith('-') ? 'remove' : 'set';
    const flags = (Array.isArray(args[2]) ? args[2] : args.slice(2)).map((f) => str(f).toLowerCase());
    const has = (f) => flags.includes(f);

    const want = (cur, f) => (mode === 'add' ? cur || has(f) : mode === 'remove' ? cur && !has(f) : has(f));
    const seenOn = [];
    const seenOff = [];
    const flagOn = [];
    const flagOff = [];
    for (const { m } of list) {
      const seen = want(m.seen, '\\seen');
      const flagged = want(m.flagged, '\\flagged');
      const del = want(this.sel.deleted.has(m.uid), '\\deleted');
      if (seen !== m.seen) (seen ? seenOn : seenOff).push(m.id);
      if (flagged !== m.flagged) (flagged ? flagOn : flagOff).push(m.id);
      m.seen = seen;
      m.flagged = flagged;
      if (del) this.sel.deleted.add(m.uid);
      else this.sel.deleted.delete(m.uid);
    }
    if (seenOn.length) await this.api.flags(seenOn, { seen: true });
    if (seenOff.length) await this.api.flags(seenOff, { seen: false });
    if (flagOn.length) await this.api.flags(flagOn, { flagged: true });
    if (flagOff.length) await this.api.flags(flagOff, { flagged: false });
    if (!silent) for (const { m, seq } of list) this.send(`* ${seq} FETCH (${uid ? `UID ${m.uid} ` : ''}FLAGS ${this.flagsOf(m)})`);
    this.send(`${tag} OK STORE completed`);
  }

  // ---------- 删除 ----------

  async expunge(uidSpec, report) {
    if (this.sel.readOnly) throw new No('Mailbox is read-only');
    const only = uidSpec ? seqSet(uidSpec, Infinity) : null;
    const msgs = this.sel.msgs;
    const targets = msgs.filter((m) => this.sel.deleted.has(m.uid) && (!only || only(m.uid)));
    if (!targets.length) return;
    // COPY 之后的删除：邮件已经移走，不再移到垃圾箱
    const ids = targets.filter((m) => !this.sel.moved.has(m.id)).map((m) => m.id);
    if (ids.length) await this.api.expunge(ids, this.sel.folder);
    const gone = new Set(targets.map((m) => m.uid));
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (gone.has(msgs[i].uid)) {
        if (report) this.send(`* ${i + 1} EXPUNGE`);
        this.sel.deleted.delete(msgs[i].uid);
        msgs.splice(i, 1);
      }
    }
  }

  // ---------- 复制 / 移动 ----------

  async copyMove(tag, args, uid, isMove) {
    if (isMove && this.sel.readOnly) throw new No('Mailbox is read-only');
    const list = this.pick(str(args[0]), uid);
    const dest = folderName(args[1]);
    if (!dest) throw new No('Mailbox does not exist', 'TRYCREATE');
    if (dest === 'Sent' || dest === 'Drafts') throw new No(`Cannot move messages into ${dest}`, 'CANNOT');
    if (!list.length) return this.send(`${tag} OK Nothing to ${isMove ? 'move' : 'copy'}`);
    if (dest === this.sel.folder) return this.send(`${tag} OK Already in ${dest}`);

    const ids = list.map(({ m }) => m.id);
    await this.api.move(ids, dest);
    // 目标文件夹里的新 UID，用于 COPYUID
    const destList = await this.loadList(dest);
    const newUid = new Map(destList.map((m) => [m.id, m.uid]));
    const pairs = list.filter(({ m }) => newUid.has(m.id));
    const code = pairs.length ? `COPYUID 1 ${uidSetString(pairs.map(({ m }) => m.uid))} ${uidSetString(pairs.map(({ m }) => newUid.get(m.id)))}` : '';

    if (isMove) {
      if (code) this.send(`* OK [${code}] Moved`);
      const gone = new Set(ids);
      const msgs = this.sel.msgs;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (gone.has(msgs[i].id)) {
          this.send(`* ${i + 1} EXPUNGE`);
          msgs.splice(i, 1);
        }
      }
      return this.send(`${tag} OK MOVE completed`);
    }
    for (const id of ids) this.sel.moved.add(id);
    this.send(`${tag} OK ${code ? `[${code}] ` : ''}COPY completed`);
  }

  // ---------- APPEND ----------

  async append(tag, args) {
    const f = folderName(args[0]);
    if (!f) throw new No('Mailbox does not exist', 'TRYCREATE');
    let flags = [];
    let i = 1;
    if (Array.isArray(args[i])) flags = args[i++].map((x) => str(x).toLowerCase());
    if (args[i] && args[i].q !== undefined) i++; // 日期
    const lit = args[i];
    if (!lit || !lit.lit) throw new Bad('Missing message literal');
    const r = await this.api.append(f, lit.lit, flags.includes('\\seen'));
    if (this.sel && this.sel.folder === f) await this.refresh(true);
    this.send(`${tag} OK [APPENDUID 1 ${r.uid}] APPEND completed`);
  }

  // ---------- SEARCH ----------

  async search(tag, args, uid) {
    let toks = args;
    if (str(toks[0]).toUpperCase() === 'CHARSET') toks = toks.slice(2);
    const msgs = this.sel.msgs;
    const maxUid = msgs.length ? msgs[msgs.length - 1].uid : 0;
    const pred = this.parseSearch(toks, maxUid);
    const hits = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (await pred(m, i + 1)) hits.push(uid ? m.uid : i + 1);
    }
    this.send(`* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}`);
    this.send(`${tag} OK SEARCH completed`);
  }

  /** 把搜索条件解析成异步判断函数 */
  parseSearch(toks, maxUid) {
    let i = 0;
    const total = () => this.sel.msgs.length;
    const self = this;
    const text = async (m, part) => {
      const msg = await loadMessage(self, m);
      if (part === 'HEADER') return msg.section([], 'HEADER').toString('utf8');
      if (part === 'BODY') return msg.section([], 'TEXT').toString('utf8');
      return msg.raw.toString('utf8');
    };
    const contains = (hay, needle) => hay.toLowerCase().includes(String(needle).toLowerCase());
    const headerVal = async (m, name) => {
      const msg = await loadMessage(self, m);
      return msg.header(name) || '';
    };

    function one() {
      const t = toks[i++];
      if (Array.isArray(t)) {
        const saved = [toks, i];
        toks = t;
        i = 0;
        const preds = [];
        while (i < toks.length) preds.push(one());
        [toks, i] = saved;
        return async (m, s) => {
          for (const p of preds) if (!(await p(m, s))) return false;
          return true;
        };
      }
      const k = str(t).toUpperCase();
      const arg = () => str(toks[i++]);
      if (/^[\d*:,]+$/.test(k)) {
        const hit = seqSet(k, total());
        return async (_m, s) => hit(s);
      }
      switch (k) {
        case 'ALL':
          return async () => true;
        case 'SEEN':
          return async (m) => m.seen;
        case 'UNSEEN':
          return async (m) => !m.seen;
        case 'FLAGGED':
          return async (m) => m.flagged;
        case 'UNFLAGGED':
          return async (m) => !m.flagged;
        case 'DELETED':
          return async (m) => self.sel.deleted.has(m.uid);
        case 'UNDELETED':
          return async (m) => !self.sel.deleted.has(m.uid);
        case 'DRAFT':
          return async (m) => !!m.draft;
        case 'UNDRAFT':
          return async (m) => !m.draft;
        case 'ANSWERED':
        case 'RECENT':
        case 'NEW':
          return async () => false;
        case 'UNANSWERED':
        case 'OLD':
          return async () => true;
        case 'UID': {
          const hit = seqSet(arg(), maxUid);
          return async (m) => hit(m.uid);
        }
        case 'SINCE':
        case 'SENTSINCE': {
          const d = parseSearchDate(arg());
          return async (m) => d === null || m.date >= d;
        }
        case 'BEFORE':
        case 'SENTBEFORE': {
          const d = parseSearchDate(arg());
          return async (m) => d === null || m.date < d;
        }
        case 'ON':
        case 'SENTON': {
          const d = parseSearchDate(arg());
          return async (m) => d === null || (m.date >= d && m.date < d + 86_400_000);
        }
        case 'LARGER': {
          const n = Number(arg());
          return async (m) => m.size > n;
        }
        case 'SMALLER': {
          const n = Number(arg());
          return async (m) => m.size < n;
        }
        case 'FROM':
        case 'TO':
        case 'CC':
        case 'BCC':
        case 'SUBJECT': {
          const v = arg();
          return async (m) => contains(await headerVal(m, k.toLowerCase()), v);
        }
        case 'HEADER': {
          const name = arg();
          const v = arg();
          return async (m) => contains(await headerVal(m, name.toLowerCase()), v);
        }
        case 'BODY': {
          const v = arg();
          return async (m) => contains(await text(m, 'BODY'), v);
        }
        case 'TEXT': {
          const v = arg();
          return async (m) => contains(await text(m, 'ALL'), v);
        }
        case 'KEYWORD':
          arg();
          return async () => false;
        case 'UNKEYWORD':
          arg();
          return async () => true;
        case 'NOT': {
          const p = one();
          return async (m, s) => !(await p(m, s));
        }
        case 'OR': {
          const a = one();
          const b = one();
          return async (m, s) => (await a(m, s)) || (await b(m, s));
        }
        default:
          throw new Bad(`Unsupported search key ${k}`);
      }
    }

    const preds = [];
    while (i < toks.length) preds.push(one());
    return async (m, s) => {
      for (const p of preds) if (!(await p(m, s))) return false;
      return true;
    };
  }

  // ---------- IDLE ----------

  startIdle(tag) {
    this.idle = {
      tag,
      timer: setInterval(() => {
        this.enqueue(async () => {
          if (this.idle && this.state === 'selected') await this.refreshIfChanged(true);
        });
      }, IDLE_POLL_MS),
    };
    this.send('+ idling');
  }

  stopIdle() {
    const { tag, timer } = this.idle;
    clearInterval(timer);
    this.idle = null;
    this.enqueue(async () => this.send(`${tag} OK IDLE terminated`));
  }
}

/**
 * 启动 IMAP 服务
 * @param {{port:number, tls?: {key:Buffer, cert:Buffer}}} opts
 */
export function startImap({ port, tlsOptions, host = '0.0.0.0' }) {
  const onConn = (secure) => (socket) => {
    socket.setKeepAlive(true, 60_000);
    new Session(socket, secure);
  };
  const server = tlsOptions ? tls.createServer(tlsOptions, onConn(true)) : net.createServer(onConn(false));
  server.listen(port, host, () => console.log(`[imap] listening on ${host}:${port}${tlsOptions ? ' (TLS)' : ' (plain, dev only)'}`));
  return server;
}
