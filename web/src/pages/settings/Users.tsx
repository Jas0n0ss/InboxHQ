import { Info, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Field, Modal, Segmented, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api, downloadFile } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { useApp } from '../../lib/store';
import { IdentityProviders } from './Identity';
import { Group, Row } from './shared';

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  is_active: number;
  last_login_at: number | null;
  mfa_enabled: number;
  idp_name: string | null;
}

function RegistrationSettings() {
  const toast = useToast();
  const { data, reload } = useAsync(
    () =>
      Promise.all([
        api.get<{ enabled: boolean; domains: string[] }>('/settings/registration'),
        api.get<{ domains: { name: string }[] }>('/settings/domains'),
      ]),
    [],
  );
  if (!data) return null;
  const [cfg, { domains }] = data;
  const all = domains.map((d) => d.name.toLowerCase());
  const allowed = cfg.domains.length ? cfg.domains : all;

  async function save(next: { enabled: boolean; domains: string[] }, msg: string) {
    try {
      // 全部勾选时存空数组，之后新增的域名自动可注册
      const list = next.domains.length === all.length ? [] : next.domains;
      await api.patch('/settings/registration', { ...next, domains: list });
      toast(msg, 'success');
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <Group title="公开注册" desc="开启后，登录页会出现「注册」入口，访客可以自己创建成员账号和同名邮箱">
      <Row first label="允许公开注册" hint={cfg.enabled ? '已开启：任何人都能在登录页注册' : '已关闭：只有管理员能创建账号'}>
        <Switch on={cfg.enabled} label="允许公开注册" onChange={(v) => save({ enabled: v, domains: allowed }, v ? '已开启公开注册' : '已关闭公开注册')} />
      </Row>
      {cfg.enabled && (
        <>
          <Row label="可注册的域名" hint="至少保留一个；只能注册未被占用的地址，admin、postmaster 等系统地址不能注册">
            <div className="flex flex-wrap justify-end gap-1.5">
              {all.map((d) => {
                const on = allowed.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    className={`badge !h-7 !px-2.5 !text-[12.5px] transition-colors ${on ? 'badge-accent' : 'opacity-60 hover:opacity-100'}`}
                    onClick={() => {
                      const next = on ? allowed.filter((x) => x !== d) : [...allowed, d];
                      if (!next.length) return toast('至少保留一个域名', 'error');
                      save({ enabled: true, domains: next }, '已更新');
                    }}
                  >
                    @{d}
                  </button>
                );
              })}
            </div>
          </Row>
          <div className="hairline-t flex gap-2.5 px-4 py-3 text-[12.5px] leading-5 text-fg-2">
            <Info size={14} className="mt-0.5 shrink-0 text-fg-3" />
            <div>新注册的地址要能收信，Cloudflare Email Routing 里需要把这些地址（或该域名的 catch-all）路由到 InboxHQ Worker。</div>
          </div>
        </>
      )}
    </Group>
  );
}

/** 收信出错时原文存在 R2 failed/ 下，这里列出来供管理员重新导入；没有失败记录时不显示 */
function FailedMail() {
  const toast = useToast();
  const { data, reload } = useAsync(() => api.get<{ items: { key: string; size: number; uploaded: string; to: string; from: string; error: string }[] }>('/settings/failed-mail'), []);
  if (!data?.items.length) return null;

  async function act(fn: () => Promise<unknown>, msg: string) {
    try {
      await fn();
      toast(msg, 'success');
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <Group title="收信失败的邮件" desc="处理来信时出错，原文已经保存，没有丢失。修复问题后可以重新导入">
      {data.items.map((it, i) => (
        <Row key={it.key} first={i === 0} label={`${it.from || '未知发件人'} → ${it.to || '未知收件人'}`} hint={`${formatTime(Date.parse(it.uploaded))} · ${it.error || '未知错误'}`}>
          <div className="flex flex-none gap-1.5">
            <button className="btn btn-secondary !h-7" onClick={() => act(() => api.post('/settings/failed-mail/retry', { key: it.key }), '已重新导入')}>
              重新导入
            </button>
            <button className="btn btn-ghost !h-7" onClick={() => act(() => downloadFile(`/settings/failed-mail/raw?key=${encodeURIComponent(it.key)}`, 'failed.eml'), '已下载')}>
              下载
            </button>
            <button
              className="btn btn-ghost !h-7 !text-danger"
              onClick={() => confirm('删除这封邮件的原文？删除后无法恢复') && act(() => api.del(`/settings/failed-mail?key=${encodeURIComponent(it.key)}`), '已删除')}
            >
              删除
            </button>
          </div>
        </Row>
      ))}
    </Group>
  );
}

export function UsersAdmin() {
  const toast = useToast();
  const { user: me, refreshMe } = useApp();
  const { data, reload } = useAsync(() => api.get<{ users: UserRow[] }>('/settings/users'), []);
  const [form, setForm] = useState<{ email: string; password: string; name: string; role: 'admin' | 'member'; createMailbox: boolean } | null>(null);

  async function patch(id: string, body: Record<string, unknown>, msg: string) {
    try {
      await api.patch(`/settings/users/${id}`, body);
      toast(msg, 'success');
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <IdentityProviders />
      <FailedMail />
      <RegistrationSettings />
      <Group
        title="用户管理"
        desc="管理员可以在这里直接创建账号，不受公开注册开关影响"
        action={
          <button className="btn btn-primary !h-7" onClick={() => setForm({ email: '', password: '', name: '', role: 'member', createMailbox: true })}>
            <Plus size={14} /> 新建用户
          </button>
        }
      >
        {!data ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : (
          data.users.map((u, i) => (
            <Row
              key={u.id}
              first={i === 0}
              label={
                <span className="flex flex-wrap items-center gap-2">
                  {u.name || u.email}
                  <span className={`badge ${u.role === 'admin' ? 'badge-accent' : ''}`}>{u.role === 'admin' ? '管理员' : '成员'}</span>
                  {!u.is_active && <span className="badge !text-danger">已停用</span>}
                  {!!u.mfa_enabled && <span className="badge">两步验证</span>}
                  {u.idp_name && <span className="badge">来自 {u.idp_name}</span>}
                  {u.id === me?.id && <span className="badge">我</span>}
                </span>
              }
              hint={`${u.email} · ${u.last_login_at ? `最近登录 ${formatTime(u.last_login_at)}` : '从未登录'}`}
            >
              {u.id !== me?.id && (
                <div className="flex items-center gap-1">
                  <button className="btn btn-ghost !h-7" onClick={() => patch(u.id, { role: u.role === 'admin' ? 'member' : 'admin' }, '角色已更新')}>
                    {u.role === 'admin' ? '设为成员' : '设为管理员'}
                  </button>
                  <button
                    className="btn btn-ghost !h-7"
                    onClick={() => {
                      const p = prompt(`为 ${u.email} 设置新密码（至少 8 位）`);
                      if (p) patch(u.id, { password: p }, '密码已重置');
                    }}
                  >
                    重置密码
                  </button>
                  {!!u.mfa_enabled && (
                    <button
                      className="btn btn-ghost !h-7"
                      onClick={async () => {
                        if (!confirm(`重置 ${u.email} 的两步验证？对方需要重新绑定验证器，当前会话会退出`)) return;
                        await api.del(`/settings/users/${u.id}/mfa`).catch((e) => toast(e.message, 'error'));
                        toast('已重置两步验证', 'success');
                        reload();
                      }}
                    >
                      重置两步验证
                    </button>
                  )}
                  <Switch on={!!u.is_active} label="启用账号" onChange={(v) => patch(u.id, { is_active: v }, v ? '已启用' : '已停用')} />
                  <button
                    className="icon-btn"
                    aria-label="删除用户"
                    onClick={async () => {
                      if (!confirm(`删除用户 ${u.email}？其邮箱会保留但不再归属任何人`)) return;
                      await api.del(`/settings/users/${u.id}`).catch((e) => toast(e.message, 'error'));
                      reload();
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              )}
            </Row>
          ))
        )}
      </Group>
      <Modal
        open={!!form}
        onClose={() => setForm(null)}
        title="新建用户"
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setForm(null)}>
              取消
            </button>
            <button
              className="btn btn-primary"
              onClick={async () => {
                if (!form) return;
                try {
                  await api.post('/settings/users', form);
                  toast('用户已创建', 'success');
                  setForm(null);
                  reload();
                  refreshMe();
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}
            >
              创建
            </button>
          </>
        }
      >
        {form && (
          <>
            <Field label="登录邮箱">
              <input className="input" type="email" placeholder="name@msfts.org" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </Field>
            <Field label="初始密码" hint="至少 8 位，请告知用户登录后修改">
              <input className="input" type="text" autoComplete="off" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </Field>
            <Field label="姓名">
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="角色">
              <Segmented
                value={form.role}
                onChange={(v) => setForm({ ...form, role: v })}
                options={[
                  { value: 'member', label: '成员' },
                  { value: 'admin', label: '管理员' },
                ]}
              />
            </Field>
            <label className="flex items-center gap-2 text-[13px]">
              <Switch on={form.createMailbox} onChange={(v) => setForm({ ...form, createMailbox: v })} /> 同时创建同名邮箱并分配给该用户
            </label>
          </>
        )}
      </Modal>
    </>
  );
}
