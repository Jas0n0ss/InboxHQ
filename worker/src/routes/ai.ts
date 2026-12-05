import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { replyDraft, rewriteText, withAIFallback } from '../lib/ai';
import { loadThreadForAI, summarizeAndStore } from '../lib/ai-tasks';
import { currentUser, HttpError } from '../lib/auth';
import { assertThreadAccess } from './threads';

const ai = new Hono<AppEnv>();

/** 线程摘要 + 行动项 + 分类 / 重要度 / 垃圾判断（结果写回线程） */
ai.post('/summarize', async (c) => {
  const user = currentUser(c);
  const { threadId, configId } = await c.req.json<{ threadId: string; configId?: string }>();
  await assertThreadAccess(c.env, user, threadId);
  const r = await summarizeAndStore(c.env, threadId, user, configId);
  if (!r) throw new HttpError(404, '线程不存在');
  return c.json(r);
});

/** 批量智能摘要（收件箱一键整理），最多 10 个线程 */
ai.post('/batch-summarize', async (c) => {
  const user = currentUser(c);
  const { threadIds, configId } = await c.req.json<{ threadIds: string[]; configId?: string }>();
  const out: Record<string, unknown> = {};
  for (const id of (threadIds || []).slice(0, 10)) {
    await assertThreadAccess(c.env, user, id);
    try {
      out[id] = await summarizeAndStore(c.env, id, user, configId);
    } catch (e) {
      out[id] = { error: (e as Error).message };
    }
  }
  return c.json({ results: out });
});

ai.post('/reply', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ threadId: string; tone?: string; instructions?: string; mode?: 'markdown' | 'plain'; configId?: string }>();
  await assertThreadAccess(c.env, user, b.threadId);
  const t = await loadThreadForAI(c.env, b.threadId);
  if (!t) throw new HttpError(404, '线程不存在');
  const { result: text, cfg } = await withAIFallback(c.env, user, b.configId, (config) =>
    replyDraft(config, t, { tone: b.tone || 'professional', instructions: b.instructions, mode: b.mode === 'markdown' ? 'markdown' : 'plain', senderName: user.name }),
    { action: '起草回复', userEmail: user.email },
  );
  return c.json({ text, model: cfg.model, provider: cfg.provider });
});

ai.post('/rewrite', async (c) => {
  const user = currentUser(c);
  const b = await c.req.json<{ text: string; action?: string; mode?: 'markdown' | 'plain'; configId?: string }>();
  if (!b.text?.trim()) throw new HttpError(400, '请先输入正文');
  if (b.text.length > 20000) throw new HttpError(400, '正文过长（上限 20000 字）');
  const { result: text, cfg } = await withAIFallback(c.env, user, b.configId, (config) =>
    rewriteText(config, b.text, b.action || 'polish', b.mode === 'markdown' ? 'markdown' : 'plain'),
    { action: '改写正文', userEmail: user.email },
  );
  return c.json({ text, model: cfg.model, provider: cfg.provider });
});

export default ai;
