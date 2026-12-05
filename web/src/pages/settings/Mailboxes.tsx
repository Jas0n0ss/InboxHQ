import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Field, Modal, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface MailboxAdminRow {
  id: string;
  address: string;
  display_name: string;
  user_id: string | null;
  owner_email: string | null;
  is_shared: number;
  alias_of: string | null;
  alias_target: string | null;
}

export function Mailboxes() {
  const toast = useToast();
  const { refreshMe } = useApp();
  const { data, reload } = useAsync(() => api.get<{ mailboxes: MailboxAdminRow[] }>('/settings/mailboxes'), []);
  const users = useAsync(() => api.get<{ users: { id: string; email: string; name: string }[] }>('/settings/users'), []);
  const [form, setForm] = useState<{ id?: string; address: string; display_name: string; user_id: string; is_shared: boolean; alias_of: string } | null>(null);

  async function save() {
    if (!form) return;
    try {
      if (form.id) await api.patch(`/settings/mailboxes/${form.id}`, { display_name: form.display_name, user_id: form.user_id || null, is_shared: form.is_shared });
      else await api.post('/settings/mailboxes', { ...form, user_id: form.user_id || null, alias_of: form.alias_of || null });
      setForm(null);
      reload();
      refreshMe();
      toast('已保存', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  const real = data?.mailboxes.filter((m) => !m.alias_of) || [];

  return (
    <>
      <Group
        title="邮箱与别名"
        desc="邮箱可分配给指定用户或设为团队共享；别名的来信会投递到目标邮箱，也可作为发件地址"
        action={
          <button className="btn btn-primary !h-7" onClick={() => setForm({ address: '', display_name: '', user_id: '', is_shared: false, alias_of: '' })}>
            <Plus size={14} /> 新建
          </button>
        }
      >
        {!data ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : (
          data.mailboxes.map((m, i) => (
            <Row
              key={m.id}
              first={i === 0}
              label={
                <span className="flex flex-wrap items-center gap-2">
                  {m.address}
                  {m.alias_of && <span className="badge">别名 → {m.alias_target}</span>}
                  {!!m.is_shared && <span className="badge badge-accent">团队共享</span>}
                </span>
              }
              hint={`${m.display_name || '未设置显示名'} · ${m.owner_email ? `归属 ${m.owner_email}` : '未分配用户'}`}
            >
              {!m.alias_of && (
                <button className="btn btn-ghost !h-7" onClick={() => setForm({ id: m.id, address: m.address, display_name: m.display_name, user_id: m.user_id || '', is_shared: !!m.is_shared, alias_of: '' })}>
                  编辑
                </button>
              )}
              <button
                className="icon-btn"
                aria-label="删除"
                onClick={async () => {
                  if (!confirm(`删除 ${m.address}？${m.alias_of ? '' : '该邮箱下的所有邮件与附件也会被永久删除！'}`)) return;
                  await api.del(`/settings/mailboxes/${m.id}`).catch((e) => toast(e.message, 'error'));
                  reload();
                  refreshMe();
                }}
              >
                <Trash2 size={14} />
              </button>
            </Row>
          ))
        )}
      </Group>
      <Modal
        open={!!form}
        onClose={() => setForm(null)}
        title={form?.id ? '编辑邮箱' : '新建邮箱 / 别名'}
        footer={
          <>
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
            <Field label="邮箱地址">
              <input className="input" value={form.address} disabled={!!form.id} placeholder="support@msfts.org" onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </Field>
            {!form.id && (
              <Field label="类型" hint="别名不单独存储邮件，来信进入目标邮箱">
                <select className="input" value={form.alias_of} onChange={(e) => setForm({ ...form, alias_of: e.target.value })}>
                  <option value="">独立邮箱</option>
                  {real.map((m) => (
                    <option key={m.id} value={m.id}>
                      别名 → {m.address}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {!form.alias_of && (
              <>
                <Field label="发件显示名">
                  <input className="input" value={form.display_name} placeholder="InboxHQ" onChange={(e) => setForm({ ...form, display_name: e.target.value })} />
                </Field>
                <Field label="分配给用户">
                  <select className="input" value={form.user_id} onChange={(e) => setForm({ ...form, user_id: e.target.value })}>
                    <option value="">不分配</option>
                    {users.data?.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name} · {u.email}
                      </option>
                    ))}
                  </select>
                </Field>
                <label className="flex items-center gap-2 text-[13px]">
                  <Switch on={form.is_shared} onChange={(v) => setForm({ ...form, is_shared: v })} /> 团队共享（所有成员可收发）
                </label>
              </>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
