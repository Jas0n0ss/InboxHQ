/** 网关健康检查：每 5 分钟连一次 IMAPS 993，看能不能收到问候语；连续失败 3 次给管理员发邮件，恢复后再发一封 */
import { connect } from 'cloudflare:sockets';
import type { Env } from '../env';
import { clientHost, PORTS } from '../routes/autoconfig';
import { sendEmail } from './sender';
import { now, parseJSON } from './util';

export const HEALTH_KEY = 'gateway_health';
const ALERT_AFTER = 3;

export interface GatewayHealth { ok: boolean; fails: number; checkedAt: number; since: number; error: string | null; alerted: boolean }

/** 连上并读到 "* OK" 才算正常 */
export async function probeImap(host: string, port: number, timeoutMs = 10_000): Promise<string | null> {
  const socket = connect({ hostname: host, port }, { secureTransport: 'on', allowHalfOpen: false });
  const timer = new Promise<string>((r) => setTimeout(() => r('连接超时'), timeoutMs));
  const read = (async () => {
    const reader = socket.readable.getReader();
    const { value } = await reader.read();
    const line = new TextDecoder().decode(value || new Uint8Array());
    return line.startsWith('* OK') ? null : `问候语异常：${line.slice(0, 80) || '空'}`;
  })().catch((e) => `连接失败：${(e as Error).message}`);
  try {
    return await Promise.race([read, timer]);
  } finally {
    socket.close().catch(() => {});
  }
}

export async function checkGateway(env: Env): Promise<GatewayHealth | null> {
  const host = clientHost(env);
  if (!host) return null;
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(HEALTH_KEY).first<{ value: string }>();
  const prev = parseJSON<GatewayHealth>(row?.value, { ok: true, fails: 0, checkedAt: 0, since: now(), error: null, alerted: false });
  const error = await probeImap(host, PORTS.imap);
  const ts = now();
  const next: GatewayHealth = error
    ? { ok: false, fails: prev.fails + 1, checkedAt: ts, since: prev.ok ? ts : prev.since, error, alerted: prev.alerted }
    : { ok: true, fails: 0, checkedAt: ts, since: prev.ok ? prev.since : ts, error: null, alerted: false };

  const admin = env.ADMIN_EMAIL;
  const domain = (env.MAIL_DOMAINS || '').split(',')[0]?.trim();
  const notify = async (subject: string, text: string) => {
    if (!admin || !domain) return;
    await sendEmail(env, { from: { name: `${env.APP_NAME || 'InboxHQ'} 监控`, address: admin }, to: [{ name: '', address: admin }], cc: [], bcc: [], subject, text, html: null, headers: { 'Auto-Submitted': 'auto-generated' }, attachments: [] }).catch((e) =>
      console.error('gateway alert failed', e),
    );
  };
  if (!next.ok && next.fails >= ALERT_AFTER && !prev.alerted) {
    next.alerted = true;
    await notify(`IMAP/SMTP 网关无法访问：${host}`, `从 ${new Date(next.since).toISOString()} 起连续 ${next.fails} 次检查 ${host}:${PORTS.imap} 失败。\n最近一次错误：${error}\n\n邮件客户端（Outlook、iPhone 邮件等）现在可能收发不了邮件，网页版不受影响。\n请检查网关服务器和容器：docker compose ps / docker compose logs gateway`);
  } else if (next.ok && prev.alerted) {
    await notify(`IMAP/SMTP 网关已恢复：${host}`, `${host}:${PORTS.imap} 已恢复访问，故障从 ${new Date(prev.since).toISOString()} 持续到 ${new Date(ts).toISOString()}。`);
  }
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(HEALTH_KEY, JSON.stringify(next), ts)
    .run();
  return next;
}
