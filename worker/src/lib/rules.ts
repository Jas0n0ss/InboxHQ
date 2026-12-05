/** 收件规则与自动回复（假期回复） */
import type { Address, Env } from '../env';
import { isLimited, bump } from './ratelimit';
import { sendEmail } from './sender';
import { parseJSON } from './util';

export interface RuleCond { from?: string; to?: string; subject?: string; body?: string }
export interface RuleAction { label?: string; archive?: boolean; trash?: boolean; read?: boolean; star?: boolean; stop?: boolean }
export interface Incoming { from: Address; to: Address[]; cc: Address[]; subject: string; text: string }

const has = (hay: string, needle?: string) => !needle?.trim() || hay.toLowerCase().includes(needle.trim().toLowerCase());
const addrs = (list: Address[]) => list.map((a) => `${a.name} <${a.address}>`).join(', ');

/** 所有填写的条件都包含即匹配；至少要填一个条件 */
export function ruleMatches(c: RuleCond, m: Incoming): boolean {
  if (![c.from, c.to, c.subject, c.body].some((v) => v?.trim())) return false;
  return has(addrs([m.from]), c.from) && has(addrs([...m.to, ...m.cc]), c.to) && has(m.subject, c.subject) && has(m.text, c.body);
}

/** 按顺序执行规则，返回执行了几条 */
export async function applyRules(env: Env, userId: string, threadId: string, messageId: string, m: Incoming): Promise<number> {
  const { results } = await env.DB.prepare('SELECT cond, action FROM mail_rules WHERE user_id = ? AND enabled = 1 ORDER BY sort, created_at')
    .bind(userId)
    .all<{ cond: string; action: string }>();
  let n = 0;
  for (const r of results) {
    if (!ruleMatches(parseJSON<RuleCond>(r.cond, {}), m)) continue;
    const a = parseJSON<RuleAction>(r.action, {});
    const stmts = [];
    if (a.label?.trim())
      stmts.push(
        env.DB.prepare(`UPDATE threads SET labels = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(labels) UNION SELECT ?)) WHERE id = ?`).bind(a.label.trim(), threadId),
      );
    if (a.archive) stmts.push(env.DB.prepare('UPDATE threads SET is_archived = 1 WHERE id = ?').bind(threadId));
    if (a.trash) stmts.push(env.DB.prepare('UPDATE threads SET is_trashed = 1 WHERE id = ?').bind(threadId));
    if (a.star) stmts.push(env.DB.prepare('UPDATE threads SET is_starred = 1 WHERE id = ?').bind(threadId));
    if (a.read) stmts.push(env.DB.prepare('UPDATE messages SET is_read = 1 WHERE id = ?').bind(messageId));
    if (stmts.length) await env.DB.batch(stmts);
    n++;
    if (a.stop) break;
  }
  return n;
}

export interface AutoReply { enabled: boolean; subject: string; body: string; start?: number | null; end?: number | null; contactsOnly?: boolean }
export const autoReplyKey = (userId: string) => `autoreply:${userId}`;

/** 不回复群发、通知和其他自动回复，避免邮件循环 */
export function isAutomated(from: string, headers: { key: string; value: string }[]): boolean {
  if (/^(no-?reply|mailer-daemon|postmaster|bounce|notifications?)[@+.-]/i.test(from)) return true;
  const h = (k: string) => headers.find((x) => x.key.toLowerCase() === k)?.value?.toLowerCase() || '';
  const auto = h('auto-submitted');
  return (!!auto && auto !== 'no') || /bulk|list|junk/.test(h('precedence')) || !!h('list-id') || !!h('list-unsubscribe') || !!h('x-autoreply');
}

/** 同一发件人 4 天内只自动回复一次 */
export async function maybeAutoReply(
  env: Env,
  userId: string,
  mailbox: { id: string; address: string; display_name: string | null },
  m: Incoming & { messageId: string; references: string[]; headers: { key: string; value: string }[] },
) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(autoReplyKey(userId)).first<{ value: string }>();
  const ar = parseJSON<AutoReply | null>(row?.value, null);
  const ts = Date.now();
  if (!ar?.enabled || !ar.body.trim() || (ar.start && ts < ar.start) || (ar.end && ts > ar.end)) return;
  const from = m.from.address.toLowerCase();
  if (!from || from === mailbox.address.toLowerCase() || isAutomated(from, m.headers)) return;
  if (ar.contactsOnly) {
    const c = await env.DB.prepare('SELECT 1 FROM contacts WHERE user_id = ? AND email = ?').bind(userId, from).first();
    if (!c) return;
  }
  const key = `autoreply:${mailbox.id}:${from}`;
  const window = 4 * 86400_000;
  if (await isLimited(env, key, 1)) return;
  await bump(env, key, window);
  await sendEmail(env, {
    from: { name: mailbox.display_name || env.DEFAULT_FROM_NAME || 'InboxHQ', address: mailbox.address },
    to: [m.from],
    cc: [],
    bcc: [],
    subject: ar.subject.trim() || `自动回复：${m.subject}`,
    text: ar.body,
    html: null,
    headers: { 'Auto-Submitted': 'auto-replied', 'X-Autoreply': 'yes', 'In-Reply-To': `<${m.messageId}>`, References: [...m.references, m.messageId].map((r) => `<${r}>`).join(' ') },
    attachments: [],
  });
}
