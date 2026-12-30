/** 待发邮件（定时发送）：存成带 send_at 的草稿，到点由 cron 或 waitUntil 发出 */
import type { AuthUser, Env } from '../env';
import { sendComposed, type ComposePayload } from '../routes/compose';
import { now, parseJSON } from './util';

/** 正在发送超过 10 分钟仍未结束，视为状态未知 */
const STUCK_MS = 10 * 60_000;

async function sendOne(env: Env, id: string): Promise<boolean> {
  const ts = now();
  // 抢占：只有一个执行者能把 send_at 改成 -1，避免 cron 和 waitUntil 重复发送
  const claimed = await env.DB.prepare(`UPDATE messages SET send_at = -1, updated_at = ? WHERE id = ? AND status = 'draft' AND send_at > 0 AND send_at <= ?`)
    .bind(ts, id, ts)
    .run();
  if (!claimed.meta.changes) return false;
  const d = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!d) return false;
  try {
    const u = await env.DB.prepare('SELECT id, email, name, role, default_from, is_active FROM users WHERE id = ?').bind(d.user_id).first<AuthUser & { is_active: number }>();
    if (!u || !u.is_active) throw new Error('账号已停用');
    const meta = parseJSON<{ attachments?: ComposePayload['attachments']; replyToMessageId?: string | null }>(d.draft_meta as string, {});
    await sendComposed(env, { ...u, via: 'jwt', scope: 'full' }, {
      draftId: id,
      from: d.from_address as string,
      to: parseJSON(d.to_addrs as string, []),
      cc: parseJSON(d.cc_addrs as string, []),
      bcc: parseJSON(d.bcc_addrs as string, []),
      subject: d.subject as string,
      mode: d.body_mode === 'markdown' ? 'markdown' : 'plain',
      body: (d.body_source as string) ?? '',
      attachments: meta.attachments || [],
      replyToMessageId: meta.replyToMessageId || null,
    });
    return true;
  } catch (e) {
    // 发送失败退回普通草稿并记下原因，用户在草稿里看到后可修改重发
    await env.DB.prepare(`UPDATE messages SET send_at = NULL, send_error = ?, updated_at = ? WHERE id = ? AND status = 'draft'`)
      .bind(String((e as Error).message || e).slice(0, 300), now(), id)
      .run();
    console.error('scheduled send failed', id, e);
    return false;
  }
}

/** 每分钟执行：发出到点的邮件，并处理卡住的发送 */
export async function flushOutbox(env: Env): Promise<number> {
  const ts = now();
  await env.DB.prepare(`UPDATE messages SET send_at = NULL, send_error = ? WHERE status = 'draft' AND send_at = -1 AND updated_at < ?`)
    .bind('发送状态未知，请先到「已发送」确认，没有的话再重新发送', ts - STUCK_MS)
    .run();
  const { results } = await env.DB.prepare(`SELECT id FROM messages WHERE status = 'draft' AND send_at > 0 AND send_at <= ? ORDER BY send_at LIMIT 50`)
    .bind(ts)
    .all<{ id: string }>();
  let sent = 0;
  for (const r of results) if (await sendOne(env, r.id)) sent++;
  return sent;
}

/** 撤销窗口结束后立即发出（cron 每分钟兜底） */
export async function sendWhenDue(env: Env, id: string, sendAt: number) {
  await new Promise((r) => setTimeout(r, Math.max(0, sendAt - now()) + 200));
  await sendOne(env, id);
}
