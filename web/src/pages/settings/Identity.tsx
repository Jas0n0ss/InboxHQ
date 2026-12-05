import { Building2, Copy, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Field, Modal, Segmented, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { Group, Row } from './shared';

interface Provider {
  id: string;
  kind: 'oidc' | 'ldap';
  name: string;
  enabled: boolean;
  config: Record<string, unknown> & { hasSecret?: boolean };
  created_at: number;
}

interface Form {
  id?: string;
  kind: 'oidc' | 'ldap';
  name: string;
  enabled: boolean;
  autoCreate: boolean;
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  emailClaim: string;
  hasSecret: boolean;
  url: string;
  bindDnTemplate: string;
  emailDomain: string;
}

function blank(kind: 'oidc' | 'ldap' = 'oidc'): Form {
  return {
    kind,
    name: '',
    enabled: true,
    autoCreate: true,
    discoveryUrl: '',
    clientId: '',
    clientSecret: '',
    scopes: 'openid profile email',
    emailClaim: '',
    hasSecret: false,
    url: 'ldaps://',
    bindDnTemplate: 'uid={username},ou=people,dc=example,dc=com',
    emailDomain: '',
  };
}

function fromProvider(provider: Provider): Form {
  const config = provider.config;
  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    enabled: provider.enabled,
    autoCreate: config.autoCreate !== false,
    discoveryUrl: String(config.discoveryUrl || ''),
    clientId: String(config.clientId || ''),
    clientSecret: '',
    scopes: String(config.scopes || 'openid profile email'),
    emailClaim: String(config.emailClaim || ''),
    hasSecret: !!config.hasSecret,
    url: String(config.url || ''),
    bindDnTemplate: String(config.bindDnTemplate || ''),
    emailDomain: String(config.emailDomain || ''),
  };
}

function summary(provider: Provider): string {
  if (provider.kind === 'oidc') {
    const url = String(provider.config.discoveryUrl || '');
    try {
      return new URL(url).host;
    } catch {
      return url || 'OIDC';
    }
  }
  return String(provider.config.url || 'LDAP');
}

export function IdentityProviders() {
  const toast = useToast();
  const { data, reload } = useAsync(() => api.get<{ providers: Provider[] }>('/settings/identity'), []);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState('');

  async function save() {
    if (!form) return;
    setSaving(true);
    try {
      const config =
        form.kind === 'oidc'
          ? {
              discoveryUrl: form.discoveryUrl.trim(),
              clientId: form.clientId.trim(),
              ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
              scopes: form.scopes.trim(),
              emailClaim: form.emailClaim.trim(),
              autoCreate: form.autoCreate,
            }
          : {
              url: form.url.trim(),
              bindDnTemplate: form.bindDnTemplate.trim(),
              emailDomain: form.emailDomain.trim(),
              autoCreate: form.autoCreate,
            };
      if (form.id) {
        await api.patch(`/settings/identity/${form.id}`, { name: form.name.trim(), enabled: form.enabled, config });
      } else {
        await api.post('/settings/identity', { kind: form.kind, name: form.name.trim(), config });
      }
      toast(form.id ? '身份源已更新' : '身份源已添加', 'success');
      setForm(null);
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function test(provider: Provider) {
    setTesting(provider.id);
    try {
      const r = await api.post<{ ok: boolean; detail: string }>(`/settings/identity/${provider.id}/test`);
      toast(r.detail, r.ok ? 'success' : 'error');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setTesting('');
    }
  }

  return (
    <>
      <Group
        title="企业身份源"
        desc="OIDC（Azure AD / Entra ID、Google Workspace、Keycloak、Okta、Authentik）与 LDAP。登录页会出现对应的企业登录入口，首次登录可按邮箱自动建号。"
        action={
          <button className="btn btn-primary !h-7" onClick={() => setForm(blank())}>
            <Plus size={14} /> 添加
          </button>
        }
      >
        {!data ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : data.providers.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
            <Building2 size={30} strokeWidth={1.2} className="text-fg-3" />
            <div className="text-[13.5px]">还没有接入企业身份源</div>
            <div className="t-footnote text-fg-2">添加 Azure AD（Entra ID）或 LDAP 后，成员可以用企业账号登录，不必单独记一套密码。</div>
          </div>
        ) : (
          data.providers.map((provider, index) => (
            <Row
              key={provider.id}
              first={index === 0}
              label={
                <span className="flex flex-wrap items-center gap-2">
                  {provider.name}
                  <span className="badge">{provider.kind === 'oidc' ? 'OIDC' : 'LDAP'}</span>
                  {!provider.enabled && <span className="badge !text-fg-3">已停用</span>}
                </span>
              }
              hint={`${summary(provider)} · ${provider.config.autoCreate === false ? '仅限已有账号' : '首次登录自动建号'}`}
            >
              <div className="flex items-center gap-1">
                <Switch
                  on={provider.enabled}
                  label="启用身份源"
                  onChange={async (value) => {
                    try {
                      await api.patch(`/settings/identity/${provider.id}`, { enabled: value });
                      reload();
                    } catch (e) {
                      toast((e as Error).message, 'error');
                    }
                  }}
                />
                <button className="btn btn-ghost !h-7" onClick={() => test(provider)} disabled={testing === provider.id}>
                  {testing === provider.id ? <Spinner size={13} /> : '测试'}
                </button>
                <button className="btn btn-ghost !h-7" onClick={() => setForm(fromProvider(provider))}>
                  编辑
                </button>
                <button
                  className="icon-btn"
                  aria-label="删除身份源"
                  onClick={async () => {
                    if (!confirm(`删除身份源「${provider.name}」？已用它登录的账号会保留，但不能再走企业登录`)) return;
                    await api.del(`/settings/identity/${provider.id}`).catch((e) => toast(e.message, 'error'));
                    reload();
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </Row>
          ))
        )}
      </Group>

      <Modal
        open={!!form}
        onClose={() => !saving && setForm(null)}
        title={form?.id ? '编辑身份源' : '添加身份源'}
        width={560}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setForm(null)} disabled={saving}>
              取消
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving || !form?.name.trim()}>
              {saving ? <Spinner size={14} /> : '保存'}
            </button>
          </>
        }
      >
        {form && (
          <>
            <div className="mb-3.5">
              <div className="t-footnote mb-1.5 font-medium text-fg-2">类型</div>
              <Segmented
                value={form.kind}
                onChange={(kind) => setForm({ ...form, kind })}
                options={[
                  { value: 'oidc', label: 'OIDC / Azure AD' },
                  { value: 'ldap', label: 'LDAP' },
                ]}
              />
            </div>
            <Field label="名称" hint="显示在登录页和用户来源里，例如「公司 Azure AD」">
              <input className="input !h-9" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="公司 Azure AD" />
            </Field>

            {form.kind === 'oidc' ? (
              <>
                <Field label="Discovery URL" hint="Azure AD：https://login.microsoftonline.com/<tenant>/v2.0/.well-known/openid-configuration">
                  <input className="input !h-9" value={form.discoveryUrl} onChange={(e) => setForm({ ...form, discoveryUrl: e.target.value })} placeholder="https://…/.well-known/openid-configuration" />
                </Field>
                <Field label="Client ID">
                  <input className="input !h-9" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} />
                </Field>
                <Field label="Client Secret" hint={form.hasSecret ? '已保存，留空表示不修改' : undefined}>
                  <input className="input !h-9" type="password" autoComplete="new-password" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} placeholder={form.hasSecret ? '••••••••' : ''} />
                </Field>
                {form.id ? (
                  <Field label="回调地址" hint="复制到 IdP 应用注册的 Redirect URI；保存后才会生效">
                    <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2">
                      <code className="min-w-0 flex-1 break-all font-mono text-[11.5px]">{`${window.location.origin}/api/auth/oidc/${form.id}/callback`}</code>
                      <button
                        type="button"
                        className="icon-btn !h-7 !w-7"
                        aria-label="复制回调地址"
                        onClick={() => navigator.clipboard.writeText(`${window.location.origin}/api/auth/oidc/${form.id}/callback`)}
                      >
                        <Copy size={13} />
                      </button>
                    </div>
                  </Field>
                ) : (
                  <p className="t-caption mb-3 text-fg-3">保存后重新打开编辑，可看到需要填到 IdP 的回调地址。</p>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <Field label="邮箱声明" hint="留空使用 email，且要求身份源标记 email_verified=true。Entra ID 等不返回该标记的，可填 upn">
                    <input className="input !h-9" value={form.emailClaim} onChange={(e) => setForm({ ...form, emailClaim: e.target.value })} placeholder="email" />
                  </Field>
                  <Field label="Scope">
                    <input className="input !h-9" value={form.scopes} onChange={(e) => setForm({ ...form, scopes: e.target.value })} />
                  </Field>
                </div>
              </>
            ) : (
              <>
                <Field label="LDAP 地址" hint="建议 ldaps://；Worker 通过 TLS 直接连接，不支持 StartTLS">
                  <input className="input !h-9" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="ldaps://dc1.corp.example.com:636" />
                </Field>
                <Field label="Bind DN 模板" hint="用 {username} 占位；AD 可用 {username}@corp.example.com，OpenLDAP 可用 uid={username},ou=people,dc=example,dc=com">
                  <input className="input !h-9 font-mono !text-[12.5px]" value={form.bindDnTemplate} onChange={(e) => setForm({ ...form, bindDnTemplate: e.target.value })} />
                </Field>
                <Field label="邮箱后缀" hint="用户只输入用户名时补这个后缀；留空则要求输入完整邮箱">
                  <input className="input !h-9" value={form.emailDomain} onChange={(e) => setForm({ ...form, emailDomain: e.target.value })} placeholder="corp.example.com" />
                </Field>
              </>
            )}

            <div className="mt-1 flex items-center justify-between rounded-xl bg-surface-2 px-3 py-2.5">
              <div>
                <div className="text-[13px]">首次登录自动建号</div>
                <div className="t-caption text-fg-3">邮箱域名必须在已启用的邮件域名里；关闭后只允许已有账号登录</div>
              </div>
              <Switch on={form.autoCreate} label="首次登录自动建号" onChange={(autoCreate) => setForm({ ...form, autoCreate })} />
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
