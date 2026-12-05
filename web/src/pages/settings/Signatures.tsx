import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Empty, Field, Modal, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface SignatureRow {
  id: string;
  name: string;
  html: string;
  mailbox_id: string | null;
  is_default: number;
}

export function Signatures() {
  const { mailboxes } = useApp();
  const toast = useToast();
  const { data, reload } = useAsync(() => api.get<{ signatures: SignatureRow[] }>('/settings/signatures'), []);
  const [form, setForm] = useState<{ id?: string; name: string; html: string; mailbox_id: string; is_default: boolean } | null>(null);

  async function save() {
    if (!form) return;
    try {
      if (form.id) await api.patch(`/settings/signatures/${form.id}`, form);
      else await api.post('/settings/signatures', form);
      setForm(null);
      reload();
      toast('签名已保存', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <Group
        title="我的签名"
        desc="签名可在写信台一键插入：Markdown 模式插入 HTML 片段，原样模式插入其纯文本"
        action={
          <button className="btn btn-primary !h-7" onClick={() => setForm({ name: '默认签名', html: '<p>此致<br><strong>InboxHQ</strong></p>', mailbox_id: '', is_default: true })}>
            <Plus size={14} /> 新建签名
          </button>
        }
      >
        {!data ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : !data.signatures.length ? (
          <Empty title="还没有签名" />
        ) : (
          data.signatures.map((s, i) => (
            <Row key={s.id} first={i === 0} label={<span className="flex items-center gap-2">{s.name}{!!s.is_default && <span className="badge badge-accent">默认</span>}</span>} hint={mailboxes.find((m) => m.id === s.mailbox_id)?.address || '适用于所有发件地址'}>
              <button className="btn btn-ghost !h-7" onClick={() => setForm({ id: s.id, name: s.name, html: s.html, mailbox_id: s.mailbox_id || '', is_default: !!s.is_default })}>
                编辑
              </button>
              <button
                className="icon-btn"
                aria-label="删除"
                onClick={async () => {
                  if (!confirm(`删除签名「${s.name}」？`)) return;
                  await api.del(`/settings/signatures/${s.id}`);
                  reload();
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
        title={form?.id ? '编辑签名' : '新建签名'}
        width={640}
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
            <div className="grid gap-x-3 sm:grid-cols-2">
              <Field label="名称">
                <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </Field>
              <Field label="关联发件地址">
                <select className="input" value={form.mailbox_id} onChange={(e) => setForm({ ...form, mailbox_id: e.target.value })}>
                  <option value="">所有地址</option>
                  {mailboxes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.address}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="签名 HTML">
              <textarea className="input font-mono !text-[12.5px]" rows={6} value={form.html} onChange={(e) => setForm({ ...form, html: e.target.value })} />
            </Field>
            <div className="t-footnote mb-1.5 font-medium text-fg-2">预览</div>
            <iframe title="签名预览" sandbox="" className="mb-3 h-28 w-full rounded-xl border border-line bg-white" srcDoc={`<body style="font-family:-apple-system,sans-serif;font-size:14px;color:#1d1d1f;margin:12px">${form.html}</body>`} />
            <label className="flex items-center gap-2 text-[13px]">
              <Switch on={form.is_default} onChange={(v) => setForm({ ...form, is_default: v })} /> 设为默认签名
            </label>
          </>
        )}
      </Modal>
    </>
  );
}
