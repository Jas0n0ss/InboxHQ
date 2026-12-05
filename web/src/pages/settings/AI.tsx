import { Bot, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Empty, Field, Modal, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface AIConfigRow {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  api_key_hint: string;
  model: string;
  system_prompt: string;
  temperature: number;
  is_enabled: boolean;
  is_default: boolean;
  scope: 'personal' | 'global';
}

interface ProviderInfo {
  id: string;
  baseUrl: string;
  model: string;
  label: string;
}

const AI_EMPTY = { name: '', provider: 'openai', base_url: '', api_key: '', model: '', system_prompt: '', temperature: 0.4, is_enabled: true, is_default: true, scope: 'personal' as 'personal' | 'global' };

export function AISettings() {
  const { user } = useApp();
  const toast = useToast();
  const { data, loading, reload } = useAsync(
    () => api.get<{ configs: AIConfigRow[]; providers: ProviderInfo[]; envDefault: { provider: string; baseUrl: string; model: string; keyHint: string } | null }>('/settings/ai-configs'),
    [],
  );
  const [form, setForm] = useState<(typeof AI_EMPTY & { id?: string }) | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [models, setModels] = useState<{ recommended: string[]; all: string[]; error?: string; loading?: boolean } | null>(null);
  const fetchSeq = useRef(0);

  const providers = data?.providers || [];

  /** 从服务商实时拉取模型列表（编辑已保存渠道时可不填 Key，使用已保存的 Key） */
  async function fetchModels(f: NonNullable<typeof form>, autoPick: boolean) {
    if (!f.id && !f.api_key) return setModels(null);
    if (f.provider === 'openai_compatible' && !f.base_url) return setModels(null);
    const seq = ++fetchSeq.current;
    setModels((m) => ({ recommended: m?.recommended || [], all: m?.all || [], loading: true }));
    try {
      const body: Record<string, unknown> = { provider: f.provider, base_url: f.base_url, api_key: f.api_key, name: f.name };
      if (f.id) body.id = f.id;
      const r = await api.post<{ recommended: string[]; all: string[] }>('/settings/ai-configs/models', body);
      if (seq !== fetchSeq.current) return;
      setModels(r);
      // 手动指定的模型已不在可用列表里时，改回「自动」
      if (autoPick) setForm((cur) => (cur && cur.model && r.all.length && !r.all.includes(cur.model) ? { ...cur, model: '' } : cur));
    } catch (e) {
      if (seq === fetchSeq.current) setModels({ recommended: [], all: [], error: (e as Error).message });
    }
  }

  // 打开表单、切换服务商、填写 Key / Base URL 后自动获取
  useEffect(() => {
    if (!form) {
      setModels(null);
      return;
    }
    const t = setTimeout(() => fetchModels(form, true), form.api_key ? 700 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form?.id, form?.provider, form?.base_url, form?.api_key, !!form]);
  const def = (p: string) => providers.find((x) => x.id === p);

  async function test(body: Record<string, unknown>, key: string) {
    setTesting(key);
    try {
      const r = await api.post<{ reply: string; latencyMs: number; model: string; configuredModel: string; fellBack: boolean }>('/settings/ai-configs/test', body);
      toast(
        r.fellBack
          ? `连接成功 · ${r.configuredModel} 已不可用，已自动改用最新的 ${r.model} · ${r.latencyMs}ms`
          : `连接成功 · ${r.configuredModel ? '' : '自动选择 '}${r.model} · ${r.latencyMs}ms`,
        'success',
      );
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setTesting(null);
    }
  }

  async function save() {
    if (!form) return;
    const body: Record<string, unknown> = { ...form };
    if (form.id && !form.api_key) delete body.api_key;
    try {
      if (form.id) await api.patch(`/settings/ai-configs/${form.id}`, body);
      else await api.post('/settings/ai-configs', body);
      toast('AI 渠道已保存', 'success');
      setForm(null);
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <Group
        title="AI 渠道"
        desc="支持 OpenAI、Claude (Anthropic)、Gemini、DeepSeek 以及任意 OpenAI Chat Completions 兼容接口。API Key 使用 AES-GCM 加密存储。"
        action={
          <button className="btn btn-primary !h-7" onClick={() => setForm({ ...AI_EMPTY, name: def('openai')?.label || '', base_url: def('openai')?.baseUrl || '', model: '' })}>
            <Plus size={14} /> 添加渠道
          </button>
        }
      >
        {loading ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : (
          <>
            {data?.envDefault && (
              <Row first label={<span className="flex items-center gap-2">环境变量默认渠道 <span className="badge">AI_PROVIDER</span></span>} hint={`${data.envDefault.provider} · ${data.envDefault.model || '自动选择模型'} · ${data.envDefault.baseUrl} · Key ${data.envDefault.keyHint}`}>
                <button className="btn btn-secondary !h-7" onClick={() => test({ env: true }, 'env')} disabled={testing === 'env'}>
                  {testing === 'env' ? <Spinner size={13} /> : <Zap size={13} />} 测试
                </button>
              </Row>
            )}
            {!data?.configs.length && !data?.envDefault && <Empty icon={<Bot size={36} strokeWidth={1.2} />} title="尚未配置 AI 渠道" hint="添加一个渠道，或在部署时设置 AI_API_KEY 等环境变量" />}
            {data?.configs.map((c, i) => (
              <Row
                key={c.id}
                first={i === 0 && !data.envDefault}
                label={
                  <span className="flex flex-wrap items-center gap-2">
                    {c.name}
                    {c.is_default && <span className="badge badge-accent">默认</span>}
                    {c.scope === 'global' && <span className="badge">全局</span>}
                    {!c.is_enabled && <span className="badge">已停用</span>}
                  </span>
                }
                hint={`${def(c.provider)?.label || c.provider} · ${c.model || '自动选择模型'} · ${c.base_url} · Key ${c.api_key_hint || '未设置'}`}
              >
                <div className="flex gap-1">
                  <button className="btn btn-secondary !h-7" onClick={() => test({ id: c.id }, c.id)} disabled={testing === c.id}>
                    {testing === c.id ? <Spinner size={13} /> : <Zap size={13} />} 测试
                  </button>
                  {(c.scope === 'personal' || user?.role === 'admin') && (
                    <>
                      <button className="btn btn-ghost !h-7" onClick={() => setForm({ ...AI_EMPTY, ...c, api_key: '' })}>
                        编辑
                      </button>
                      <button
                        className="icon-btn"
                        aria-label="删除"
                        onClick={async () => {
                          if (!confirm(`删除 AI 渠道「${c.name}」？`)) return;
                          await api.del(`/settings/ai-configs/${c.id}`);
                          reload();
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </div>
              </Row>
            ))}
          </>
        )}
      </Group>

      <Group title="AI 能力" desc="配置渠道后，以下功能会自动可用">
        <Row first label="线程摘要与行动项" hint="阅读邮件时点击「AI 摘要」，生成摘要、To-Do、分类、重要度与垃圾邮件判断" />
        <Row label="智能回复草稿" hint="在快捷回复中选择语气（简洁 / 专业 / 友好 / 正式），一键起草并可填入写信台" />
        <Row label="润色 / 扩写 / 纠错 / 翻译" hint="写信台工具栏「AI」菜单，支持撤销" />
        <Row label="收件箱智能整理" hint="列表顶部 ✨ 按钮批量生成摘要与分类；设置 AI_AUTO_CLASSIFY=true 可在收信时自动处理" />
      </Group>

      <Modal
        open={!!form}
        onClose={() => setForm(null)}
        title={form?.id ? '编辑 AI 渠道' : '添加 AI 渠道'}
        width={560}
        footer={
          <>
            <button
              className="btn btn-secondary mr-auto"
              onClick={() => form && test(form.id && !form.api_key ? { id: form.id } : { ...form }, 'form')}
              disabled={testing === 'form'}
            >
              {testing === 'form' ? <Spinner size={13} /> : <Zap size={13} />} 测试连接
            </button>
            <button className="btn btn-secondary" onClick={() => setForm(null)}>
              取消
            </button>
            <button className="btn btn-primary" onClick={save}>
              保存
            </button>
          </>
        }
      >
        {form && (
          <>
            <Field label="服务商">
              <select
                className="input"
                value={form.provider}
                onChange={(e) => {
                  const d = def(e.target.value);
                  setForm({ ...form, provider: e.target.value, name: d?.label || form.name, base_url: d?.baseUrl || '', model: '' });
                }}
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Field>
            {form.provider === 'gemini' && (
              <div className="mb-3 rounded-[10px] bg-[var(--surface-2)] px-3 py-2.5 text-[12px] text-[var(--fg-2)]">
                Google Gemini 会按请求出口地区限制使用。Cloudflare Worker 所在地区不被支持时会返回「User location is not supported」；请改用 OpenAI / DeepSeek / Claude，或把 Base URL 指向支持地区的中转代理。若还配置了其他渠道，调用时会自动切换。
              </div>
            )}
            <div className="grid gap-x-3 sm:grid-cols-2">
              <Field label="名称">
                <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </Field>
              <Field label="模型">
                <input
                  className="input"
                  list="ai-model-options"
                  value={form.model}
                  placeholder="自动（始终使用最新可用模型）"
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                />
                <datalist id="ai-model-options">
                  {models?.all.map((m) => <option key={m} value={m} />)}
                </datalist>
              </Field>
            </div>
            <div className="-mt-1 mb-3 rounded-[10px] bg-[var(--surface-2)] px-3 py-2.5 text-[12px]">
              <div className="mb-1.5 flex items-center gap-2 text-[var(--fg-2)]">
                <span>默认「自动」：调用时实时获取并使用最新可用模型，模型下线会自动切换。也可以固定一个：</span>
                <button className="icon-btn !h-6 !w-6 ml-auto" aria-label="重新获取模型" onClick={() => fetchModels(form, false)} disabled={models?.loading}>
                  {models?.loading ? <Spinner size={12} /> : <RefreshCw size={12} />}
                </button>
              </div>
              {!models && <div className="text-[var(--fg-3)]">{form.id ? '正在读取…' : '填写 API Key 后自动获取'}</div>}
              {models?.error && <div className="text-[var(--danger)]">{models.error}</div>}
              {models && !models.error && !models.loading && !models.recommended.length && <div className="text-[var(--fg-3)]">没有获取到可用的对话模型，请手动填写</div>}
              {!!models?.recommended.length && (
                <div className="flex flex-wrap gap-1.5">
                  <button className={`badge cursor-pointer !px-2.5 !py-1 ${!form.model ? 'badge-accent' : ''}`} onClick={() => setForm({ ...form, model: '' })}>
                    自动（推荐）
                  </button>
                  {models.recommended.map((m) => (
                    <button
                      key={m}
                      className={`badge cursor-pointer !px-2.5 !py-1 font-mono ${form.model === m ? 'badge-accent' : ''}`}
                      onClick={() => setForm({ ...form, model: m })}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              )}
              {!!models?.all.length && form.model && !models.all.includes(form.model) && (
                <div className="mt-1.5 text-[var(--amber)]">「{form.model}」不在该渠道的可用列表中，调用时会自动换成最新可用模型</div>
              )}
              {!!models?.all.length && <div className="mt-1.5 text-[var(--fg-3)]">共 {models.all.length} 个可用模型，模型输入框可下拉选择全部</div>}
            </div>
            <Field label="Base URL" hint={form.provider === 'openai_compatible' ? '填写兼容接口地址，例如 https://api.example.com/v1（会请求 /chat/completions）' : '留空使用官方默认地址'}>
              <input className="input" value={form.base_url} placeholder={def(form.provider)?.baseUrl} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
            </Field>
            <Field label="API Key" hint={form.id ? '留空表示保持原 Key 不变' : '加密存储，界面仅显示脱敏后的值'}>
              <input className="input font-mono" type="password" autoComplete="off" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} />
            </Field>
            <Field label="系统提示词（可选）" hint="会附加在每次 AI 请求之前，例如署名、公司背景、写作偏好">
              <textarea className="input" rows={3} value={form.system_prompt} onChange={(e) => setForm({ ...form, system_prompt: e.target.value })} />
            </Field>
            <Field label={`温度：${form.temperature.toFixed(1)}`}>
              <input type="range" min={0} max={1.5} step={0.1} value={form.temperature} onChange={(e) => setForm({ ...form, temperature: parseFloat(e.target.value) })} className="w-full accent-[var(--accent)]" />
            </Field>
            <div className="flex flex-wrap gap-5">
              <label className="flex items-center gap-2 text-[13px]">
                <Switch on={form.is_enabled} onChange={(v) => setForm({ ...form, is_enabled: v })} /> 启用
              </label>
              <label className="flex items-center gap-2 text-[13px]">
                <Switch on={form.is_default} onChange={(v) => setForm({ ...form, is_default: v })} /> 设为默认
              </label>
              {user?.role === 'admin' && (
                <label className="flex items-center gap-2 text-[13px]">
                  <Switch on={form.scope === 'global'} onChange={(v) => setForm({ ...form, scope: v ? 'global' : 'personal' })} /> 全局渠道（所有成员可用）
                </label>
              )}
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
