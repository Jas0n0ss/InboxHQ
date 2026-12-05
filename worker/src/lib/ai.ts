/**
 * 多 AI 服务商适配器：OpenAI / Anthropic (Claude) / Gemini / DeepSeek / 任意 OpenAI Chat Completions 兼容接口
 */
import type { AuthUser, Env } from '../env';
import { encryptionSecret, HttpError } from './auth';
import { decryptSecret } from './crypto';
import { getSetting, setSetting } from './db';
import { parseJSON } from './util';
import { sendAdminAlert } from './admin-alert';

export type AIProvider = 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'openai_compatible';

export const PROVIDER_DEFAULTS: Record<AIProvider, { baseUrl: string; model: string; label: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', label: 'OpenAI' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', label: 'Claude (Anthropic)' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', label: 'Google Gemini' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', label: 'DeepSeek' },
  openai_compatible: { baseUrl: '', model: '', label: 'OpenAI 兼容接口' },
};

export function isProvider(p: string): p is AIProvider {
  return p in PROVIDER_DEFAULTS;
}

export interface AIConfig {
  id: string | null;
  name: string;
  provider: AIProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  temperature: number;
  /** 用于缓存自动选出的可用模型；留空则不缓存 */
  env?: Env;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface AIConfigRow {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  api_key_enc: string;
  model: string;
  system_prompt: string;
  temperature: number;
  is_enabled: number;
  user_id: string | null;
}

export async function rowToConfig(env: Env, row: AIConfigRow): Promise<AIConfig> {
  const provider = isProvider(row.provider) ? row.provider : 'openai_compatible';
  return {
    id: row.id,
    name: row.name,
    provider,
    baseUrl: row.base_url || PROVIDER_DEFAULTS[provider].baseUrl,
    apiKey: await decryptSecret(row.api_key_enc, encryptionSecret(env)),
    model: (row.model || '').trim(), // 留空 = 自动使用最新可用模型
    systemPrompt: row.system_prompt || '',
    temperature: row.temperature ?? 0.4,
    env,
  };
}

export function envConfig(env: Env): AIConfig | null {
  if (!env.AI_API_KEY) return null;
  const provider = isProvider(env.AI_PROVIDER || '') ? (env.AI_PROVIDER as AIProvider) : 'openai';
  return {
    id: null,
    name: '环境变量默认渠道',
    provider,
    baseUrl: env.AI_BASE_URL || PROVIDER_DEFAULTS[provider].baseUrl,
    apiKey: env.AI_API_KEY,
    model: (env.AI_MODEL || '').trim(), // 留空 = 自动使用最新可用模型
    systemPrompt: '',
    temperature: 0.4,
    env,
  };
}

/** 解析使用哪个 AI 配置：指定 ID > 用户默认 > 全局默认 > 环境变量 */
export async function resolveAIConfig(env: Env, user: AuthUser | null, configId?: string | null): Promise<AIConfig> {
  if (configId) {
    const row = await env.DB.prepare('SELECT * FROM ai_configs WHERE id = ? AND is_enabled = 1 AND (user_id IS NULL OR user_id = ?)')
      .bind(configId, user?.id ?? '')
      .first<AIConfigRow>();
    if (row) return rowToConfig(env, row);
  }
  const row = await env.DB.prepare(
    `SELECT * FROM ai_configs WHERE is_enabled = 1 AND (user_id = ? OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC, is_default DESC, updated_at DESC LIMIT 1`,
  )
    .bind(user?.id ?? '')
    .first<AIConfigRow>();
  if (row) return rowToConfig(env, row);
  const fromEnv = envConfig(env);
  if (fromEnv) return fromEnv;
  throw new HttpError(400, '尚未配置 AI 服务。请在「设置 → AI 助手」中添加渠道，或设置 AI_API_KEY 环境变量');
}

/** 所有可用渠道，按「指定 > 用户默认 > 全局默认 > 其他 > 环境变量」排序 */
export async function resolveAIConfigCandidates(env: Env, user: AuthUser | null, configId?: string | null): Promise<AIConfig[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM ai_configs WHERE is_enabled = 1 AND (user_id = ? OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC, is_default DESC, updated_at DESC`,
  )
    .bind(user?.id ?? '')
    .all<AIConfigRow>();

  const configs: AIConfig[] = [];
  if (configId) {
    const hit = results.find((row) => row.id === configId);
    if (hit) configs.push(await rowToConfig(env, hit));
  }
  for (const row of results) {
    if (!configs.some((cfg) => cfg.id === row.id)) configs.push(await rowToConfig(env, row));
  }
  const fromEnv = envConfig(env);
  if (fromEnv) configs.push(fromEnv);
  if (!configs.length) throw new HttpError(400, '尚未配置 AI 服务。请在「设置 → AI 助手」中添加渠道，或设置 AI_API_KEY 环境变量');
  return configs;
}

/** 地区限制类错误：可以换一个渠道再试 */
function isRegionBlockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /location is not supported|not supported for the API use|不支持当前请求所在地区/i.test(message);
}

/** 渠道故障通知：同一组失败渠道 30 分钟内只发一封，避免每个请求都轰炸管理员 */
const AI_ALERT_KEY = 'ai_failover_alerts';
const AI_ALERT_COOLDOWN = 30 * 60 * 1000;

export interface AIChannelFailure {
  name: string;
  provider: string;
  model: string;
  error: string;
}

function isAvailabilityFailure(error: Error): boolean {
  const status = (error as Error & { providerStatus?: number }).providerStatus;
  if (status && (status >= 500 || [401, 403, 408, 409, 429].includes(status))) return true;
  return /location is not supported|not supported for the API use|不支持当前请求所在地区|缺少 API Key|缺少 Base URL|无法连接|network|fetch failed|timeout|超时|aborted|HTTP\s*(401|403|408|409|429|5\d\d)|已自动尝试/i.test(
    error.message,
  );
}

async function shouldSendAIFailoverAlert(env: Env, key: string): Promise<boolean> {
  try {
    const raw = await getSetting(env, AI_ALERT_KEY);
    const map = parseJSON<Record<string, number>>(raw, {});
    const ts = Date.now();
    if ((map[key] ?? 0) + AI_ALERT_COOLDOWN > ts) return false;
    map[key] = ts;
    const trimmed = Object.fromEntries(
      Object.entries(map)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20),
    );
    await setSetting(env, AI_ALERT_KEY, JSON.stringify(trimmed));
    return true;
  } catch {
    return false;
  }
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function stamp(ts: number): string {
  return `${new Date(ts).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/** AI 渠道故障 / 自动切换邮件模板（ai-failover-v1） */
export function renderAIFailoverEmail(input: {
  appName: string;
  at: number;
  failures: AIChannelFailure[];
  used: { name: string; provider: string; model: string } | null;
  action?: string;
  userEmail?: string;
  /** 测试告警：主题和正文会明确标注，避免被当成真实故障 */
  test?: boolean;
}): { subject: string; text: string; html: string } {
  const { appName, at, failures, used, action, userEmail, test } = input;
  const names = failures.map((item) => item.name).join('、');
  const prefix = test ? '[测试] ' : '';
  const subject = `${prefix}${
    used ? `[${appName}] AI 渠道故障，已切换：${names} → ${used.name}` : `[${appName}] AI 渠道全部不可用：${names}`
  }`;

  const lines = [
    `${appName} AI 渠道监控`,
    `时间：${stamp(at)}`,
    test ? '这是一封测试告警，用于验证 alert@ 发件与管理员收件链路，不会影响真实 AI 请求。' : '',
    action ? `动作：${action}` : '',
    userEmail ? `请求账号：${userEmail}` : '',
    '',
    '故障渠道：',
    ...failures.map((item) => `- ${item.name}（${item.provider} · ${item.model || '自动模型'}）：${item.error.slice(0, 300)}`),
    '',
    used
      ? `已自动切换到：${used.name}（${used.provider} · ${used.model || '自动模型'}），本次请求已由该渠道完成。`
      : '所有已配置的 AI 渠道均调用失败，AI 功能暂时不可用。请检查 API Key、余额、网络或地区限制。',
    '',
    '同一组故障渠道 30 分钟内只发送一次通知；本地邮件收发不受影响。',
    `本邮件由 alert@ 发件账号自动发送，模板 ai-failover-v1。`,
  ].filter((line) => line !== '');

  const rows = failures
    .map(
      (item) => `      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;">${esc(item.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;color:#6e6e73;font-size:12px;">${esc(item.provider)} · ${esc(item.model || '自动模型')}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e8e8ed;color:#d70015;font-size:12px;">${esc(item.error.slice(0, 300))}</td>
      </tr>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html lang="zh-CN"><body style="margin:0;padding:24px;background:#f5f5f7;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:14px;border:1px solid #e8e8ed;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;color:#1d1d1f;">
    <div style="padding:18px 20px;border-bottom:1px solid #e8e8ed;border-left:4px solid ${used ? '#ff9f0a' : '#d70015'};">
      <div style="font-size:12px;color:#86868b;letter-spacing:.04em;">${esc(appName)} AI 渠道监控</div>
      <h1 style="margin:6px 0 0;font-size:19px;">${test ? '测试告警：' : ''}${used ? '渠道故障，已自动切换' : '所有 AI 渠道不可用'}</h1>
      <div style="margin-top:6px;font-size:13px;color:#6e6e73;">${stamp(at)}</div>
    </div>
    <div style="padding:16px 20px;font-size:13px;line-height:1.6;">
      ${action ? `<p style="margin:0 0 6px;">动作：${esc(action)}${userEmail ? ` · 账号：${esc(userEmail)}` : ''}</p>` : ''}
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead><tr>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">故障渠道</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">服务商 / 模型</th>
          <th align="left" style="padding:8px 10px;border-bottom:1px solid #d2d2d7;color:#6e6e73;font-weight:600;">错误</th>
        </tr></thead>
        <tbody>
${rows}
        </tbody>
      </table>
      <p style="margin:14px 0 0;">${used ? `已自动切换到 <strong>${esc(used.name)}</strong>（${esc(used.provider)} · ${esc(used.model || '自动模型')}），本次请求已由该渠道完成。` : '所有已配置的 AI 渠道均调用失败，AI 功能暂时不可用。请检查 API Key、余额、网络或地区限制。'}</p>
      <p style="margin:10px 0 0;color:#6e6e73;font-size:12px;">同一组故障渠道 30 分钟内只发送一次通知；本地邮件收发不受影响。模板 ai-failover-v1。</p>
    </div>
  </div>
</body></html>`;

  return { subject, text: lines.join('\n'), html };
}

async function notifyAIFailover(
  env: Env,
  failures: { cfg: AIConfig; error: Error }[],
  used: AIConfig | null,
  context?: { action?: string; userEmail?: string },
): Promise<void> {
  if (!failures.some((item) => isAvailabilityFailure(item.error))) return;
  const key = failures
    .map((item) => `${item.cfg.provider}:${item.cfg.name}`)
    .sort()
    .join('|');
  if (!(await shouldSendAIFailoverAlert(env, `${key}${used ? '' : '|all'}`))) return;

  const mail = renderAIFailoverEmail({
    appName: env.APP_NAME || 'InboxHQ',
    at: Date.now(),
    failures: failures.map((item) => ({
      name: item.cfg.name,
      provider: item.cfg.provider,
      model: item.cfg.model,
      error: item.error.message,
    })),
    used: used ? { name: used.name, provider: used.provider, model: used.model } : null,
    action: context?.action,
    userEmail: context?.userEmail,
  });
  await sendAdminAlert(env, { ...mail, tag: 'ai-failover', template: 'ai-failover-v1' });
}

/**
 * 多渠道路由：依次尝试已配置渠道。
 * 任一渠道失败（地区限制、Key/余额、限流、超时、网络错误等）都会自动换下一个；
 * 发生切换或全部失败时，发模板化邮件通知管理员。
 */
export async function withAIFallback<T>(
  env: Env,
  user: AuthUser | null,
  configId: string | null | undefined,
  run: (cfg: AIConfig) => Promise<T>,
  context?: { action?: string; userEmail?: string },
): Promise<{ result: T; cfg: AIConfig }> {
  const configs = await resolveAIConfigCandidates(env, user, configId);
  const failures: { cfg: AIConfig; error: Error }[] = [];

  for (let index = 0; index < configs.length; index++) {
    const cfg = configs[index];
    try {
      const result = await run(cfg);
      if (failures.length) await notifyAIFailover(env, failures, cfg, context).catch((e) => console.error('ai failover alert failed', e));
      return { result, cfg };
    } catch (error) {
      failures.push({ cfg, error: error instanceof Error ? error : new Error(String(error)) });
      if (index < configs.length - 1) console.warn(`AI 渠道 ${cfg.name} 调用失败，尝试下一个渠道`);
    }
  }

  await notifyAIFailover(env, failures, null, context).catch((e) => console.error('ai failover alert failed', e));
  const last = failures[failures.length - 1]?.error;
  if (last instanceof HttpError) throw last;
  throw new HttpError(502, `AI 请求失败：${last?.message || '所有渠道均不可用'}`);
}

/** 健康检查：探测所有已启用渠道的模型列表接口；至少一个可用才算 AI 服务正常 */
export async function probeAIChannels(env: Env): Promise<{
  configured: number;
  ok: number;
  latencyMs: number | null;
  detail: string;
  skipped: boolean;
}> {
  const { results } = await env.DB.prepare('SELECT * FROM ai_configs WHERE is_enabled = 1 LIMIT 20').all<AIConfigRow>();
  const configs: AIConfig[] = [];
  for (const row of results) configs.push(await rowToConfig(env, row));
  const fromEnv = envConfig(env);
  if (fromEnv) configs.push(fromEnv);
  if (!configs.length) return { configured: 0, ok: 0, latencyMs: null, detail: '未配置 AI 渠道', skipped: true };

  const started = performance.now();
  const checks = await Promise.all(
    configs.map(async (cfg) => {
      const begin = performance.now();
      try {
        await listModels(cfg);
        return { ok: true, latency: Math.round(performance.now() - begin), error: '' };
      } catch (e) {
        return { ok: false, latency: 0, error: `${cfg.name}: ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 100)}` };
      }
    }),
  );
  const healthy = checks.filter((item) => item.ok);
  return {
    configured: configs.length,
    ok: healthy.length,
    latencyMs: healthy.length ? Math.min(...healthy.map((item) => item.latency)) : Math.round(performance.now() - started),
    detail: healthy.length
      ? `${healthy.length}/${configs.length} 个渠道可用`
      : checks.filter((item) => item.error).map((item) => item.error).join('；'),
    skipped: false,
  };
}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

async function rawChat(
  cfg: AIConfig,
  system: string,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number } = {},
): Promise<string> {
  if (!cfg.apiKey) throw new HttpError(400, `AI 渠道「${cfg.name}」缺少 API Key`);
  if (!cfg.baseUrl) throw new HttpError(400, `AI 渠道「${cfg.name}」缺少 Base URL`);
  const sys = [cfg.systemPrompt, system].filter(Boolean).join('\n\n');
  const maxTokens = opts.maxTokens ?? 1500;

  let res: Response;
  if (cfg.provider === 'anthropic') {
    const base = trimSlash(cfg.baseUrl).replace(/\/v1$/, '');
    res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens, system: sys, temperature: cfg.temperature, messages }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await parse(res, cfg);
    return ((data.content as { type: string; text?: string }[]) || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('');
  }

  if (cfg.provider === 'gemini') {
    const base = trimSlash(cfg.baseUrl);
    res = await fetch(`${base}/models/${encodeURIComponent(cfg.model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': cfg.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: sys ? { parts: [{ text: sys }] } : undefined,
        contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: {
          temperature: cfg.temperature,
          maxOutputTokens: maxTokens,
          ...(opts.json ? { responseMimeType: 'application/json' } : {}),
        },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await parse(res, cfg);
    const cands = (data.candidates as { content?: { parts?: { text?: string }[] } }[]) || [];
    return (cands[0]?.content?.parts || []).map((p) => p.text || '').join('');
  }

  // OpenAI / DeepSeek / 兼容接口
  const base = trimSlash(cfg.baseUrl);
  const body: Record<string, unknown> = {
    model: cfg.model,
    temperature: cfg.temperature,
    max_tokens: maxTokens,
    messages: [...(sys ? [{ role: 'system', content: sys }] : []), ...messages],
  };
  if (opts.json && (cfg.provider === 'openai' || cfg.provider === 'deepseek')) body.response_format = { type: 'json_object' };
  res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await parse(res, cfg);
  const choices = (data.choices as { message?: { content?: string } }[]) || [];
  return choices[0]?.message?.content || '';
}

async function parse(res: Response, cfg: AIConfig): Promise<Record<string, unknown>> {
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const err = data.error as { message?: string } | string | undefined;
    let msg = typeof err === 'string' ? err : err?.message || text.slice(0, 300);
    if (cfg.provider === 'gemini' && /location is not supported/i.test(msg)) {
      msg = 'Google Gemini 不支持当前请求所在地区（Cloudflare Worker 出口 IP 所在国家/地区被限制）。请改用 OpenAI、DeepSeek 或 Claude，或把该渠道的 Base URL 指向支持地区的中转代理。';
    }
    const error = new HttpError(502, `AI 请求失败（${cfg.name} · ${res.status}）：${msg}`) as HttpError & { providerStatus?: number };
    error.providerStatus = res.status;
    throw error;
  }
  return data;
}

// ---------------- 模型列表 ----------------

export interface ModelList {
  /** 自动挑选的最新 3 个常用对话模型 */
  recommended: string[];
  /** 该渠道可用的全部对话模型（新 → 旧） */
  all: string[];
}

/** 非对话类模型（向量、语音、图片、审核等）不出现在列表里 */
const NON_CHAT = /(embed|embedding|tts|whisper|transcribe|audio|realtime|speech|dall-e|image|imagen|veo|moderation|search|similarity|edit|instruct|babbage|davinci|computer-use|aqa|learnlm|gemma|robotics|live|native-audio|-tts)/i;

interface RawModel {
  id: string;
  created: number;
}

async function fetchModels(cfg: AIConfig): Promise<RawModel[]> {
  if (!cfg.apiKey) throw new HttpError(400, `AI 渠道「${cfg.name}」缺少 API Key`);
  if (!cfg.baseUrl) throw new HttpError(400, `AI 渠道「${cfg.name}」缺少 Base URL`);
  if (cfg.provider === 'anthropic') {
    const base = trimSlash(cfg.baseUrl).replace(/\/v1$/, '');
    const res = await fetch(`${base}/v1/models?limit=1000`, {
      headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15_000),
    });
    const data = await parse(res, cfg);
    return ((data.data as { id: string; created_at?: string }[]) || []).map((m) => ({
      id: m.id,
      created: m.created_at ? Date.parse(m.created_at) / 1000 : 0,
    }));
  }
  if (cfg.provider === 'gemini') {
    const res = await fetch(`${trimSlash(cfg.baseUrl)}/models?pageSize=1000`, { headers: { 'x-goog-api-key': cfg.apiKey }, signal: AbortSignal.timeout(15_000) });
    const data = await parse(res, cfg);
    return ((data.models as { name: string; supportedGenerationMethods?: string[] }[]) || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => ({ id: m.name.replace(/^models\//, ''), created: 0 }));
  }
  const res = await fetch(`${trimSlash(cfg.baseUrl)}/models`, { headers: { Authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15_000) });
  const data = await parse(res, cfg);
  return ((data.data as { id: string; created?: number }[]) || []).map((m) => ({ id: m.id, created: m.created || 0 }));
}

/** 模型「系列」：去掉日期、latest、preview 等后缀，用于每个系列只推荐一个 */
function family(id: string): string {
  return id
    .toLowerCase()
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{3,4})$/, '')
    .replace(/-(latest|preview|exp|experimental)(-.*)?$/, '')
    .replace(/[-.]?\d+(\.\d+)*/g, '') // 去掉版本号：claude-sonnet-4-5 → claude-sonnet，gpt-4o-mini → gpt-o-mini
    .replace(/--+/g, '-');
}

/** 从模型名里取出版本号用于排序（没有发布时间时使用，例如 Gemini） */
function versionOf(id: string): number {
  const m = id.match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : 0;
}

function isUnstable(id: string): boolean {
  return /(preview|exp|experimental|beta|alpha|-\d{2}-\d{2}$)/i.test(id);
}

export async function listModels(cfg: AIConfig): Promise<ModelList> {
  const raw = (await fetchModels(cfg)).filter((m) => m.id && !NON_CHAT.test(m.id));
  const anyCreated = raw.some((m) => m.created > 0);
  const sorted = [...raw].sort((a, b) => {
    if (anyCreated && b.created !== a.created) return b.created - a.created;
    const v = versionOf(b.id) - versionOf(a.id);
    if (v) return v;
    return Number(isUnstable(a.id)) - Number(isUnstable(b.id));
  });
  const all = [...new Set(sorted.map((m) => m.id))];

  // 推荐：优先正式版，每个系列取最新的一个，凑满 3 个；正式版不够时再用预览版补
  const recommended: string[] = [];
  const seen = new Set<string>();
  for (const pass of [false, true]) {
    for (const id of all) {
      if (recommended.length >= 3) break;
      if (!pass && isUnstable(id)) continue;
      const f = family(id);
      if (seen.has(f)) continue;
      seen.add(f);
      recommended.push(id);
    }
  }
  return { recommended, all };
}

/** 模型不存在 / 已下线 / 不对当前账号开放 */
function isModelMissing(e: unknown): boolean {
  const msg = (e as Error)?.message || '';
  return /· 404）|model_not_found|does not exist|not[ _]found|Model Not Exist|is not supported|no longer available|not available|deprecated|decommissioned|invalid model|unknown model/i.test(msg);
}

/** 服务商在报错里推荐的替代模型，例如 Gemini："Please update your code to use models/xxx" */
function suggestedModel(e: unknown): string | null {
  const m = ((e as Error)?.message || '').match(/\buse (?:the )?(?:model )?(?:models\/)?([a-z][\w.:-]*\d[\w.:-]*)/i);
  return m ? m[1].replace(/[.,;:]+$/, '') : null;
}

function modelCacheKey(cfg: AIConfig): string {
  return `ai_model:${cfg.provider}:${trimSlash(cfg.baseUrl)}:${cfg.model || 'auto'}`;
}

const MAX_MODEL_ATTEMPTS = 6;

/**
 * 全自动选模型：
 * 1. 优先用上次成功的模型（缓存），其次用配置里填写的模型；模型留空 = 自动
 * 2. 模型 404 / 已下线时，先试服务商报错里推荐的模型，再按「最新 → 旧」依次尝试该渠道的可用模型
 * 3. 成功后记住这个模型，下次直接用
 */
export async function chatWithFallback(
  cfg: AIConfig,
  system: string,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number } = {},
): Promise<{ text: string; model: string; fellBack: boolean }> {
  const cached = cfg.env ? await getSetting(cfg.env, modelCacheKey(cfg)).catch(() => null) : null;
  const queue = [cached, cfg.model].filter((m): m is string => !!m);
  const tried: string[] = [];
  let listed = false;
  let lastErr: unknown = null;

  while (tried.length < MAX_MODEL_ATTEMPTS) {
    if (!queue.length) {
      if (listed) break;
      listed = true;
      try {
        const l = await listModels(cfg);
        queue.push(...l.recommended, ...l.all);
      } catch (e) {
        throw lastErr ?? e;
      }
      continue;
    }
    const model = queue.shift()!;
    if (tried.includes(model)) continue;
    tried.push(model);
    try {
      const text = await rawChat({ ...cfg, model }, system, messages, opts);
      if (cfg.env && model !== cached) await setSetting(cfg.env, modelCacheKey(cfg), model).catch(() => {});
      return { text, model, fellBack: !!cfg.model && model !== cfg.model };
    } catch (e) {
      if (!isModelMissing(e)) throw e;
      lastErr = e;
      const hint = suggestedModel(e);
      if (hint && !tried.includes(hint)) queue.unshift(hint);
    }
  }
  if (lastErr) {
    throw new HttpError(502, `${(lastErr as Error).message}（已自动尝试：${tried.join('、')}）`);
  }
  throw new HttpError(502, `AI 渠道「${cfg.name}」没有获取到可用的对话模型`);
}

export async function chat(
  cfg: AIConfig,
  system: string,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number } = {},
): Promise<string> {
  return (await chatWithFallback(cfg, system, messages, opts)).text;
}

export function extractJSON<T>(raw: string): T {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const s = fenced ? fenced[1] : raw;
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < 0) throw new HttpError(502, 'AI 返回内容不是有效 JSON');
  try {
    return JSON.parse(s.slice(start, end + 1)) as T;
  } catch {
    throw new HttpError(502, 'AI 返回内容不是有效 JSON');
  }
}

// ---------------- 业务提示词 ----------------

export interface ThreadForAI {
  subject: string;
  messages: { from: string; date: string; text: string }[];
}

function threadToText(t: ThreadForAI, limit = 24_000): string {
  const parts = t.messages.map((m, i) => `### 邮件 ${i + 1}\n发件人：${m.from}\n时间：${m.date}\n\n${m.text.trim()}`);
  let s = `主题：${t.subject}\n\n${parts.join('\n\n')}`;
  if (s.length > limit) s = `${s.slice(0, limit / 3)}\n\n……（中间内容已省略）……\n\n${s.slice(-(limit * 2) / 3)}`;
  return s;
}

const LANG_RULE = '输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。';

export async function summarizeThread(cfg: AIConfig, t: ThreadForAI) {
  const raw = await chat(
    cfg,
    `你是专业的邮件助理。阅读邮件线程，输出 JSON：{"summary": "3-5 句话的线程摘要", "todos": ["需要收件人采取的关键行动项，没有则为空数组"], "category": "work|personal|finance|notification|promotion|social|spam|other 之一", "priority": "high|normal|low", "is_spam": false, "labels": ["最多 3 个简短标签"]}。只输出 JSON。${LANG_RULE}`,
    [{ role: 'user', content: threadToText(t) }],
    { json: true, maxTokens: 1200 },
  );
  const r = extractJSON<{ summary?: string; todos?: string[]; category?: string; priority?: string; is_spam?: boolean; labels?: string[] }>(raw);
  return {
    summary: String(r.summary || '').trim(),
    todos: Array.isArray(r.todos) ? r.todos.map(String).slice(0, 10) : [],
    category: String(r.category || 'other'),
    priority: ['high', 'normal', 'low'].includes(String(r.priority)) ? String(r.priority) : 'normal',
    is_spam: !!r.is_spam,
    labels: Array.isArray(r.labels) ? r.labels.map(String).slice(0, 3) : [],
  };
}

const TONES: Record<string, string> = {
  concise: '简洁直接，只保留必要信息',
  professional: '专业、礼貌、条理清晰',
  friendly: '友好、温暖、自然',
  formal: '正式、得体',
  casual: '轻松随意',
};

export async function replyDraft(
  cfg: AIConfig,
  t: ThreadForAI,
  opts: { tone: string; instructions?: string; mode: 'markdown' | 'plain'; senderName?: string },
): Promise<string> {
  const tone = TONES[opts.tone] || TONES.professional;
  const fmt = opts.mode === 'markdown' ? '可以使用简洁的 Markdown（段落、列表），不要使用标题。' : '只输出纯文本，不要使用任何 Markdown 符号。';
  const raw = await chat(
    cfg,
    `你是邮件写作助手，为用户起草对最后一封邮件的回复。语气：${tone}。${fmt}只输出回复正文本身，不要包含主题行、不要引用原文、不要解释。${opts.senderName ? `署名为：${opts.senderName}。` : ''}${LANG_RULE}`,
    [{ role: 'user', content: `${threadToText(t)}\n\n${opts.instructions ? `回复要点：${opts.instructions}` : ''}` }],
    { maxTokens: 1200 },
  );
  return stripFence(raw);
}

const ACTIONS: Record<string, string> = {
  polish: '润色这段邮件正文，使表达更流畅、得体，保持原意与长度大致不变',
  expand: '扩写这段邮件正文，补充必要的细节与过渡，使其更完整',
  fix: '只纠正错别字、语法与标点错误，不改变措辞风格',
  shorten: '精简这段邮件正文，去掉冗余，保留关键信息',
  formal: '把这段邮件正文改写得更正式、专业',
  friendly: '把这段邮件正文改写得更友好、亲切',
  translate_en: '自动识别源语言，把这段邮件正文翻译成自然地道的英文',
  translate_zh: '自动识别源语言，把这段邮件正文翻译成自然地道的简体中文',
};

export async function rewriteText(cfg: AIConfig, text: string, action: string, mode: 'markdown' | 'plain'): Promise<string> {
  const task = ACTIONS[action] || ACTIONS.polish;
  const fmt = mode === 'markdown' ? '保留原有的 Markdown 结构。' : '输出纯文本，不要添加任何 Markdown 符号。';
  const raw = await chat(cfg, `你是邮件写作助手。任务：${task}。${fmt}只输出处理后的正文，不要任何解释。`, [{ role: 'user', content: text }], {
    maxTokens: 2000,
  });
  return stripFence(raw);
}

function stripFence(s: string): string {
  const m = s.trim().match(/^```(?:\w+)?\n([\s\S]*?)\n```$/);
  return (m ? m[1] : s).trim();
}
