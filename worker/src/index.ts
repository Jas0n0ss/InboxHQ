/**
 * InboxHQ Worker 入口
 *  - fetch：Hono REST API（/api/*），其余路径交给 Workers Assets（React SPA）
 *  - email：Cloudflare Email Routing 收信
 */
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv, Env } from './env';
import { HttpError, requireAuth } from './lib/auth';
import { ensureBootstrap } from './lib/db';
import { handleEmail } from './lib/inbound';
import { checkServices } from './lib/health';
import { flushOutbox } from './lib/outbox';
import aiRoutes from './routes/ai';
import authRoutes from './routes/auth';
import composeRoutes, { sendComposed, type ComposePayload } from './routes/compose';
import contactsRoutes from './routes/contacts';
import { downloads, files } from './routes/files';
import settingsRoutes from './routes/settings';
import autoconfigRoutes from './routes/autoconfig';
import syncRoutes from './routes/sync';
import threadsRoutes from './routes/threads';
import { currentUser } from './lib/auth';

const app = new Hono<AppEnv>();

app.use('/api/*', secureHeaders());
// 外部调用（API Key）允许跨域；浏览器端同源访问不受影响
app.use(
  '/api/*',
  cors({
    origin: '*',
    allowHeaders: ['Authorization', 'Content-Type', 'X-API-Key', 'X-File-Name'],
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
);

app.use('/api/*', async (c, next) => {
  try {
    await ensureBootstrap(c.env);
  } catch (e) {
    const msg = (e as Error).message || '';
    if (/no such table/i.test(msg)) {
      return c.json({ error: '数据库尚未初始化，请先执行 npm run db:migrate:local（或 :remote）' }, 503);
    }
    throw e;
  }
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true, app: c.env.APP_NAME || 'InboxHQ', time: new Date().toISOString() }));

app.route('/api/auth', authRoutes);
app.route('/', autoconfigRoutes);

const api = new Hono<AppEnv>();
api.use('*', requireAuth);
api.route('/threads', threadsRoutes);
api.route('/compose', composeRoutes);
api.route('/files', files);
api.route('/', downloads);
api.route('/contacts', contactsRoutes);
api.route('/settings', settingsRoutes);
api.route('/ai', aiRoutes);
api.route('/sync', syncRoutes);

/** 便捷外部接口：POST /api/send（与 /api/compose/send 相同，适合 API Key 调用） */
api.post('/send', async (c) => {
  const p = await c.req.json<ComposePayload>();
  return c.json(await sendComposed(c.env, currentUser(c), { ...p, mode: p.mode === 'markdown' ? 'markdown' : 'plain' }));
});

app.route('/api', api);

app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
  // 详细错误只写日志，不返回给前端，避免泄露 SQL、路径等内部信息
  const ref = crypto.randomUUID().slice(0, 8);
  console.error(`[${ref}] ${c.req.method} ${c.req.path}`, err);
  return c.json({ error: `服务器内部错误（编号 ${ref}）` }, 500);
});

// 非 /api 路径（理论上由 assets 直接处理，这里作为兜底）
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

import { purgeOldSpam } from './lib/security';
import { dailyCleanup } from './lib/cleanup';

export default {
  fetch: app.fetch,
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    await handleEmail(message, env, ctx);
  },
  // 每天一次：过期垃圾邮件移到垃圾箱，再清理垃圾箱和无用文件
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (event.cron === '* * * * *') {
      ctx.waitUntil(flushOutbox(env).catch((e) => console.error('outbox failed', e)));
      if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 0) ctx.waitUntil(checkServices(env).catch((e) => console.error('service check failed', e)));
      return;
    }
    ctx.waitUntil(
      (async () => {
        console.log(`purged ${await purgeOldSpam(env)} spam threads`);
        console.log(`cleanup ${await dailyCleanup(env)}`);
      })().catch((e) => console.error('scheduled failed', e)),
    );
  },
} satisfies ExportedHandler<Env>;
