/**
 * 邮件核心服务健康检查：D1、R2、MX、IMAP 网关、发信渠道。
 * 每 5 分钟由 Cron 跑一次，结果写进 settings 供设置页展示；
 * 连续 3 次失败或恢复时，由 alert@<域名> 给管理员发模板化告警邮件。
 */
import { connect } from 'cloudflare:sockets';
import type { Address, Env } from '../env';
import { clientHost, PORTS } from '../routes/autoconfig';
import { sendEmail } from './sender';
import { now, parseJSON, uid } from './util';

export const HEALTH_KEY = 'gateway_health';
export const SERVICE_KEY = 'service_health';
export const CHECK_INTERVAL_MINUTES = 5;
export const ALERT_AFTER = 3;
export const REALERT_HOURS = 6;
const PROBE_TIMEOUT_MS = 8_000;

export type ServiceId = 'database' | 'storage' | 'routing' | 'gateway' | 'outbound';

export interface ServiceState {
  id: ServiceId;
  label: string;
  ok: boolean;
  /** 未部署的检查项：显示为「未启用」，不参与告警 */
  skipped?: boolean;
  latencyMs: number | null;
  checkedAt: number;
  error: string | null;
  detail?: string;
  /** 连续失败次数 */
  fails: number;
  /** 当前状态开始时间 */
  since: number;
  alerted: boolean;
  lastAlertAt: number | null;
}

export interface ServiceSnapshot {
  checkedAt: number;
  services: ServiceState[];
}

const LABELS: Record<ServiceId, string> = {
  database: '数据库 D1',
  storage: '对象存储 R2',
  routing: '邮件路由 MX',
  gateway: '收信网关 IMAP',
  outbound: '发信渠道 Resend',
};

const ORDER: ServiceId[] = ['database', 'storage', 'routing', 'gateway', 'outbound'];

interface ProbeResult {
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
  detail?: string;
  skipped?: boolean;
}

function freshService(id: ServiceId, at = now()): ServiceState {
  return {
    id,
    label: LABELS[id],
    ok: true,
    latencyMs: null,
    checkedAt: 0,
    error: null,
    fails: 0,
    since: at,
    alerted: false,
    lastAlertAt: null,
  };
}

/** 上次检查结果；首次运行时所有服务视为正常，等第一轮探测再判定 */
export async function loadServiceSnapshot(env: Env): Promise<ServiceSnapshot> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(SERVICE_KEY).first<{ value: string }>();
  const parsed = parseJSON<ServiceSnapshot | null>(row?.value ?? '', null);
  if (!parsed?.services?.length) return { checkedAt: 0, services: ORDER.map((id) => freshService(id)) };

  const byId = new Map(parsed.services.map((s) => [s.id, s]));
  return {
    checkedAt: parsed.checkedAt || 0,
    services: ORDER.map((id) => {
      const prev = byId.get(id);
      return prev ? { ...freshService(id, parsed.checkedAt || now()), ...prev, id, label: LABELS[id] } : freshService(id);
    }),
  };
}

/** 主邮件域名；数据库里没有时按 MAIL_DOMAINS 自动补一条，保证 alert@ 地址可用 */
export async function primaryDomain(env: Env): Promise<{ id: string; name: string } | null> {
  const existing = await env.DB.prepare('SELECT id, name FROM domains WHERE is_active = 1 ORDER BY created_at LIMIT 1').first<{ id: string; name: string }>();
  if (existing) return existing;

  const name = (env.MAIL_DOMAINS || '').split(',')[0]?.trim().toLowerCase();
  if (!name) return null;
  const id = uid('dom');
  await env.DB.prepare('INSERT OR IGNORE INTO domains (id, name, is_active, signature_html, created_at) VALUES (?, ?, 1, ?, ?)')
    .bind(id, name, '', now())
    .run();
  return env.DB.prepare('SELECT id, name FROM domains WHERE name = ?').bind(name).first<{ id: string; name: string }>();
}

function elapsed(start: number): number {
  return Math.round(performance.now() - start);
}

async function probeDatabase(env: Env): Promise<ProbeResult> {
  const start = performance.now();
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
    return { ok: true, latencyMs: elapsed(start), error: null };
  } catch (e) {
    return { ok: false, latencyMs: elapsed(start), error: `D1 查询失败：${(e as Error).message}` };
  }
}

async function probeStorage(env: Env): Promise<ProbeResult> {
  const start = performance.now();
  try {
    // 对象不存在也说明桶可读；只有绑定或网络错误才算失败
    await env.BUCKET.head('__inboxhq_healthcheck__');
    return { ok: true, latencyMs: elapsed(start), error: null };
  } catch (e) {
    return { ok: false, latencyMs: elapsed(start), error: `R2 访问失败：${(e as Error).message}` };
  }
}

async function probeRouting(env: Env, domain: { name: string } | null): Promise<ProbeResult> {
  if (!domain) return { ok: true, latencyMs: null, error: null, skipped: true, detail: '未配置邮件域名' };
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain.name)}&type=MX`, {
      headers: { accept: 'application/dns-json' },
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as { Answer?: { type: number; data?: string }[] };
    if (!res.ok) return { ok: false, latencyMs: elapsed(start), error: `DNS 查询失败（HTTP ${res.status}）` };
    const mx = data.Answer?.filter((a) => a.type === 15) ?? [];
    if (!mx.length) return { ok: false, latencyMs: elapsed(start), error: `未找到 ${domain.name} 的 MX 记录` };
    return { ok: true, latencyMs: elapsed(start), error: null, detail: `${mx.length} 条 MX` };
  } catch (e) {
    return { ok: false, latencyMs: elapsed(start), error: `DNS 查询失败：${(e as Error).name === 'AbortError' ? '超时' : (e as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 连上并读到 "* OK" 才算正常 */
export function probeImap(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<string | null> {
  const socket = connect({ hostname: host, port }, { secureTransport: 'on', allowHalfOpen: false });
  const timer = new Promise<string>((resolve) => setTimeout(() => resolve('连接超时'), timeoutMs));
  const read = (async () => {
    const reader = socket.readable.getReader();
    const { value } = await reader.read();
    const line = new TextDecoder().decode(value || new Uint8Array());
    return line.startsWith('* OK') ? null : `问候语异常：${line.slice(0, 80) || '空'}`;
  })().catch((e) => `连接失败：${(e as Error).message}`);
  return Promise.race([read, timer]).finally(() => {
    socket.close().catch(() => {});
  });
}

async function probeGateway(env: Env): Promise<ProbeResult> {
  const host = clientHost(env);
  if (!host) return { ok: true, latencyMs: null, error: null, skipped: true, detail: '未部署 IMAP / SMTP 网关' };
  const start = performance.now();
  const error = await probeImap(host, PORTS.imap);
  return error
    ? { ok: false, latencyMs: elapsed(start), error: `${host}:${PORTS.imap} ${error}` }
    : { ok: true, latencyMs: elapsed(start), error: null, detail: `${host}:${PORTS.imap}` };
}

async function probeOutbound(env: Env): Promise<ProbeResult> {
  const provider = (env.SEND_PROVIDER || 'resend').toLowerCase();
  if (provider === 'log') return { ok: true, latencyMs: 0, error: null, detail: 'SEND_PROVIDER=log，仅记录不发送' };
  if (provider !== 'resend') return { ok: false, latencyMs: null, error: `不支持的发信渠道：${provider}` };
  if (!env.RESEND_API_KEY) return { ok: false, latencyMs: null, error: '未配置 RESEND_API_KEY' };

  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.resend.com/domains?limit=1', {
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}` },
      signal: controller.signal,
    });
    if (res.ok) return { ok: true, latencyMs: elapsed(start), error: null };
    // 只给发信权限的 Key 读不了 /domains，但 401/403 说明 API 本身可达，不能据此判故障
    if (res.status === 401 || res.status === 403) {
      return { ok: true, latencyMs: elapsed(start), error: null, detail: 'API 可达，Key 无读取权限' };
    }
    return { ok: false, latencyMs: elapsed(start), error: `Resend API 返回 ${res.status}` };
  } catch (e) {
    return { ok: false, latencyMs: elapsed(start), error: `Resend 连接失败：${(e as Error).name === 'AbortError' ? '超时' : (e as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 合并单次探测结果，维护连续失败次数、故障起始时间与告警标记 */
export function mergeServiceState(prev: ServiceState, result: ProbeResult, at: number): ServiceState {
  if (result.skipped) {
    return {
      ...prev,
      ok: true,
      skipped: true,
      latencyMs: null,
      checkedAt: at,
      error: null,
      detail: result.detail,
      fails: 0,
      since: prev.ok === false ? at : prev.since,
      alerted: false,
      lastAlertAt: null,
    };
  }
  const ok = result.ok;
  const fails = ok ? 0 : prev.ok === false ? prev.fails + 1 : 1;
  return {
    ...prev,
    ok,
    skipped: false,
    latencyMs: result.latencyMs,
    checkedAt: at,
    error: ok ? null : result.error,
    detail: result.detail,
    fails,
    since: ok ? (prev.ok === false ? at : prev.since) : prev.ok === false ? prev.since : at,
    alerted: ok ? false : prev.alerted,
    lastAlertAt: ok ? null : prev.lastAlertAt,
  };
}

export interface AlertEmail {
  subject: string;
  text: string;
  html: string;
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function stamp(ts: number): string {
  return `${new Date(ts).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/** 内置告警模板：每次告警与恢复都套用同一份，正文包含所有服务的当前状态 */
export function renderServiceAlert(input: {
  appName: string;
  at: number;
  services: ServiceState[];
  down: ServiceState[];
  recovered: ServiceState[];
  from: string;
  to: string;
}): AlertEmail {
  const { appName, at, services, down, recovered, from, to } = input;
  const abnormal = down.length > 0;
  const title = abnormal ? '服务异常' : '服务恢复';
  const names = (list: ServiceState[]) => list.map((s) => s.label).join('、');
  const subject = abnormal
    ? `[${appName}] 服务异常：${names(down)}`
    : `[${appName}] 服务恢复：${names(recovered)}`;

  const rows = services
    .map((s) => {
      const state = s.skipped ? '未启用' : s.ok ? '正常' : '异常';
      const color = s.skipped ? '#86868b' : s.ok ? '#1a9c4a' : '#d70015';
      const latency = s.latencyMs === null ? '—' : `${s.latencyMs} ms`;
      const note = s.error || s.detail || '—';
      return `      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;">${esc(s.label)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;color:${color};font-weight:600;">${state}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;font-family:ui-monospace,Menlo,monospace;">${latency}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;color:#6e6e73;font-size:12px;">${stamp(s.checkedAt)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;color:#6e6e73;font-size:12px;">${esc(note)}</td>
      </tr>`;
    })
    .join('\n');

  const lines = [
    `${appName} 服务监控`,
    `检查时间：${stamp(at)}`,
    abnormal ? `异常服务：${names(down)}` : '',
    recovered.length ? `已恢复：${names(recovered)}` : '',
    '',
    '当前状态：',
    ...services.map((s) => {
      const state = s.skipped ? '未启用' : s.ok ? '正常' : `异常（连续 ${s.fails} 次失败）`;
      const latency = s.latencyMs === null ? '—' : `${s.latencyMs} ms`;
      const note = s.error || s.detail;
      return `- ${s.label}：${state}，延迟 ${latency}，检查于 ${stamp(s.checkedAt)}${note ? `，${note}` : ''}`;
    }),
    '',
    `策略：连续 ${ALERT_AFTER} 次检查失败触发告警，${REALERT_HOURS} 小时内不重复；恢复后自动发送恢复通知。`,
    `本邮件由 ${from} 自动发送给 ${to}，模板 service-alert-v1。`,
  ].filter((line) => line !== '');

  const html = `<!doctype html>
<html lang="zh-CN"><body style="margin:0;padding:24px;background:#f5f5f7;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:14px;border:1px solid #e8e8ed;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;color:#1d1d1f;">
    <div style="padding:18px 20px;border-bottom:1px solid #e8e8ed;border-left:4px solid ${abnormal ? '#d70015' : '#1a9c4a'};">
      <div style="font-size:12px;color:#86868b;letter-spacing:.04em;">${esc(appName)} 服务监控</div>
      <h1 style="margin:6px 0 0;font-size:19px;">${title}</h1>
      <div style="margin-top:6px;font-size:13px;color:#6e6e73;">${stamp(at)}</div>
    </div>
    <div style="padding:16px 20px;font-size:13px;line-height:1.6;">
      ${abnormal ? `<p style="margin:0 0 10px;">以下服务连续 ${ALERT_AFTER} 次检查失败：<strong>${esc(names(down))}</strong></p>` : ''}
      ${recovered.length ? `<p style="margin:0 0 10px;">以下服务已恢复：<strong>${esc(names(recovered))}</strong></p>` : ''}
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead><tr>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">服务</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">状态</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">延迟</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">最后检查</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">备注</th>
        </tr></thead>
        <tbody>
${rows}
        </tbody>
      </table>
      <p style="margin:14px 0 0;color:#6e6e73;font-size:12px;">连续 ${ALERT_AFTER} 次失败触发告警，${REALERT_HOURS} 小时内不重复；恢复后自动发送恢复通知。模板 service-alert-v1。</p>
      <p style="margin:6px 0 0;color:#86868b;font-size:12px;">由 ${esc(from)} 自动发送给 ${esc(to)}。</p>
    </div>
  </div>
</body></html>`;

  return { subject, text: lines.join('\n'), html };
}

async function adminRecipient(env: Env): Promise<string | null> {
  const configured = (env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (configured) return configured;
  const row = await env.DB.prepare("SELECT email FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY created_at LIMIT 1").first<{ email: string }>();
  return row?.email ?? null;
}

/** 自动创建 alert@ 发件账号与邮箱；账号不可登录（is_active=0，密码哈希为占位符） */
async function ensureAlertSender(env: Env, domain: { id: string; name: string }): Promise<Address> {
  const address = `alert@${domain.name}`;
  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(address).first<{ id: string }>();
  let userId = user?.id ?? null;
  if (!userId) {
    const t = now();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, email, name, password_hash, role, is_active, token_version, created_at, updated_at)
       VALUES (?, ?, ?, '!', 'member', 0, 0, ?, ?)`,
    )
      .bind(uid('usr'), address, `${env.APP_NAME || 'InboxHQ'} 监控`, t, t)
      .run();
    userId = (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(address).first<{ id: string }>())?.id ?? null;
  }
  const mailbox = await env.DB.prepare('SELECT id FROM mailboxes WHERE address = ?').bind(address).first<{ id: string }>();
  if (!mailbox) {
    await env.DB.prepare('INSERT OR IGNORE INTO mailboxes (id, address, domain_id, display_name, user_id, is_shared, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .bind(uid('mbx'), address, domain.id, `${env.APP_NAME || 'InboxHQ'} 监控`, userId, now())
      .run();
  }
  return { name: `${env.APP_NAME || 'InboxHQ'} 监控`, address };
}

async function sendAlert(env: Env, snapshot: ServiceSnapshot, down: ServiceState[], recovered: ServiceState[], domain: { id: string; name: string }): Promise<void> {
  const to = await adminRecipient(env);
  if (!to) {
    console.error('service alert skipped: no admin recipient');
    return;
  }
  const from = await ensureAlertSender(env, domain);
  const mail = renderServiceAlert({
    appName: env.APP_NAME || 'InboxHQ',
    at: snapshot.checkedAt,
    services: snapshot.services,
    down,
    recovered,
    from: from.address,
    to,
  });
  await sendEmail(env, {
    from,
    to: [{ name: '', address: to }],
    cc: [],
    bcc: [],
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-InboxHQ-Alert': 'service-health',
      'X-InboxHQ-Template': 'service-alert-v1',
      'X-Entity-Ref-ID': crypto.randomUUID(),
    },
    attachments: [],
  });
}

/** 通用管理员告警：自动确保 alert@ 发件账号存在，供服务监控与 AI 故障通知共用 */
export async function sendAdminAlert(
  env: Env,
  mail: { subject: string; text: string; html: string; tag: string; template: string },
): Promise<boolean> {
  const domain = await primaryDomain(env);
  if (!domain) return false;
  const to = await adminRecipient(env);
  if (!to) return false;
  const from = await ensureAlertSender(env, domain);
  await sendEmail(env, {
    from,
    to: [{ name: '', address: to }],
    cc: [],
    bcc: [],
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-InboxHQ-Alert': mail.tag,
      'X-InboxHQ-Template': mail.template,
      'X-Entity-Ref-ID': crypto.randomUUID(),
    },
    attachments: [],
  });
  return true;
}

/** 跑一轮检查；结果落库，满足条件时发告警或恢复邮件 */
export async function checkServices(env: Env): Promise<ServiceSnapshot> {
  const previous = await loadServiceSnapshot(env);
  const prevById = new Map(previous.services.map((s) => [s.id, s]));
  const domain = await primaryDomain(env);
  const results = await Promise.all([
    probeDatabase(env),
    probeStorage(env),
    probeRouting(env, domain),
    probeGateway(env),
    probeOutbound(env),
  ]);

  const at = now();
  const services = ORDER.map((id, index) => mergeServiceState(prevById.get(id) ?? freshService(id, at), results[index], at));
  const usable = services.filter((s) => !s.skipped);

  const down = usable.filter(
    (s) => !s.ok && s.fails >= ALERT_AFTER && (!s.alerted || (s.lastAlertAt ?? 0) + REALERT_HOURS * 3600_000 <= at),
  );
  const recovered = usable.filter((s) => s.ok && prevById.get(s.id)?.alerted);
  for (const service of down) {
    service.alerted = true;
    service.lastAlertAt = at;
  }

  const snapshot: ServiceSnapshot = { checkedAt: at, services };
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(SERVICE_KEY, JSON.stringify(snapshot), at)
    .run();

  // 兼容「邮件客户端」设置页读取的旧键
  const gateway = services.find((s) => s.id === 'gateway');
  if (gateway) {
    const legacy = {
      ok: gateway.ok,
      fails: gateway.fails,
      checkedAt: gateway.checkedAt,
      since: gateway.since,
      error: gateway.error,
      alerted: gateway.alerted,
    };
    await env.DB.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
      .bind(HEALTH_KEY, JSON.stringify(legacy), at)
      .run();
  }

  if ((down.length || recovered.length) && domain) {
    try {
      await sendAlert(env, snapshot, down, recovered, domain);
    } catch (e) {
      console.error('service alert email failed', e);
    }
  }
  return snapshot;
}
