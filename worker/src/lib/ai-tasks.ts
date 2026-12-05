import type { AuthUser, Env } from '../env';
import { summarizeThread, withAIFallback, type ThreadForAI } from './ai';
import { loadBody } from './db';
import { htmlToText } from './util';

export async function loadThreadForAI(env: Env, threadId: string): Promise<ThreadForAI | null> {
  const thread = await env.DB.prepare('SELECT subject FROM threads WHERE id = ?').bind(threadId).first<{ subject: string }>();
  if (!thread) return null;
  const { results } = await env.DB.prepare(
    `SELECT from_name, from_address, body_text, body_html, body_r2_key, COALESCE(received_at, sent_at, created_at) AS ts
     FROM messages WHERE thread_id = ? AND status != 'draft' ORDER BY ts ASC LIMIT 30`,
  )
    .bind(threadId)
    .all<{ from_name: string; from_address: string; body_text: string | null; body_html: string | null; body_r2_key: string | null; ts: number }>();
  const messages = [];
  for (const m of results) {
    const body = await loadBody(env, m);
    const text = body.text || (body.html ? htmlToText(body.html) : '');
    messages.push({
      from: m.from_name ? `${m.from_name} <${m.from_address}>` : m.from_address,
      date: new Date(m.ts).toISOString(),
      // 去掉引用的历史内容，节省 token
      text: text
        .split('\n')
        .filter((l) => !l.trim().startsWith('>'))
        .join('\n')
        .slice(0, 8000),
    });
  }
  return { subject: thread.subject, messages };
}

/**
 * 生成摘要并保存。applySpam = true（收信自动处理）时，AI 判断为垃圾邮件会把线程移到垃圾邮件；
 * 手动点「AI 摘要」只给出判断，不会移动邮件。
 */
export async function summarizeAndStore(env: Env, threadId: string, user: AuthUser | null, configId?: string | null, applySpam = false) {
  const t = await loadThreadForAI(env, threadId);
  if (!t) return null;
  const { result: r } = await withAIFallback(env, user, configId, (cfg) => summarizeThread(cfg, t), { action: '线程摘要', userEmail: user?.email });
  await env.DB.prepare(
    `UPDATE threads SET ai_summary = ?, ai_todos = ?, ai_category = ?, ai_priority = ?, ai_updated_at = ? WHERE id = ?`,
  )
    .bind(r.summary, JSON.stringify(r.todos), r.category, r.priority, Date.now(), threadId)
    .run();
  if (applySpam && r.is_spam) {
    await env.DB.prepare(`UPDATE threads SET ai_is_spam = 1, spam_reason = 'AI 判断为垃圾邮件', spam_at = ? WHERE id = ? AND ai_is_spam = 0`)
      .bind(Date.now(), threadId)
      .run();
  }
  return r;
}

export async function autoClassifyThread(env: Env, threadId: string, userId: string | null): Promise<void> {
  let user: AuthUser | null = null;
  if (userId) {
    const u = await env.DB.prepare('SELECT id, email, name, role, default_from FROM users WHERE id = ?').bind(userId).first<Omit<AuthUser, 'via'>>();
    if (u) user = { ...u, via: 'jwt' };
  }
  await summarizeAndStore(env, threadId, user, null, true);
}
