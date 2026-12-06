import { Globe, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Field, Modal, Spinner, Switch, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { Group, Row, Status } from './shared';

interface DomainRow {
  id: string;
  name: string;
  is_active: number;
  dns_mx_ok: number;
  dns_spf_ok: number;
  dns_dkim_ok: number;
  dns_dmarc_ok: number;
  dns_checked_at: number | null;
  signature_html: string;
  catch_all_mailbox_id: string | null;
  mailbox_count: number;
}

export function Domains() {
  const toast = useToast();
  const { data, reload } = useAsync(() => api.get<{ domains: DomainRow[] }>('/settings/domains'), []);
  const boxes = useAsync(() => api.get<{ mailboxes: { id: string; address: string; alias_of: string | null }[] }>('/settings/mailboxes'), []);
  const [checking, setChecking] = useState<string | null>(null);
  const [editing, setEditing] = useState<DomainRow | null>(null);

  async function check(d: DomainRow) {
    setChecking(d.id);
    try {
      await api.post(`/settings/domains/${d.id}/check`);
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setChecking(null);
    }
  }

  return (
    <>
      <Group
        title="邮件域名"
        desc="每个域名需要在 Cloudflare 中开启 Email Routing（收信）并在 Resend 中验证（发信）。详见 DEPLOY.md。"
        action={
          <button
            className="btn btn-primary !h-7"
            onClick={async () => {
              const name = prompt('输入要添加的域名，例如 example.com');
              if (!name) return;
              try {
                await api.post('/settings/domains', { name });
                reload();
              } catch (e) {
                toast((e as Error).message, 'error');
              }
            }}
          >
            <Plus size={14} /> 添加域名
          </button>
        }
      >
        {!data ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : (
          data.domains.map((d, i) => (
            <div key={d.id} className={`px-4 py-3 ${i ? 'hairline-t' : ''}`}>
              <div className="flex flex-wrap items-center gap-3">
                <Globe size={16} className="text-accent" />
                <span className="t-headline flex-1">{d.name}</span>
                <span className="t-caption text-fg-3">{d.mailbox_count} 个邮箱</span>
                <button className="btn btn-secondary !h-7" onClick={() => check(d)} disabled={checking === d.id}>
                  {checking === d.id ? <Spinner size={13} /> : <RefreshCw size={13} />} 检测 DNS
                </button>
                <button className="btn btn-ghost !h-7" onClick={() => setEditing(d)}>
                  设置
                </button>
                <button
                  className="icon-btn"
                  aria-label="删除域名"
                  onClick={async () => {
                    if (!confirm(`删除域名 ${d.name}？`)) return;
                    await api.del(`/settings/domains/${d.id}`).catch((e) => toast(e.message, 'error'));
                    reload();
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <div className="t-footnote mt-2 flex flex-wrap gap-x-5 gap-y-1 pl-7 text-fg-2">
                <span className="flex items-center gap-1.5"><Status ok={!!d.dns_mx_ok} /> MX（Email Routing）</span>
                <span className="flex items-center gap-1.5"><Status ok={!!d.dns_spf_ok} /> SPF</span>
                <span className="flex items-center gap-1.5"><Status ok={!!d.dns_dkim_ok} /> DKIM</span>
                <span className="flex items-center gap-1.5"><Status ok={!!d.dns_dmarc_ok} /> DMARC</span>
                <span className="text-fg-3">{d.dns_checked_at ? `检测于 ${formatTime(d.dns_checked_at)}` : '尚未检测'}</span>
              </div>
            </div>
          ))
        )}
      </Group>

      <Group title="DNS 记录参考" desc="收信由 Cloudflare Email Routing 自动添加；发信以 Resend 控制台显示的值为准">
        <div className="t-footnote overflow-x-auto p-4 font-mono leading-[1.8] text-fg-2">
          <div>MX    @                  route1/2/3.mx.cloudflare.net（Email Routing 自动添加）</div>
          <div>TXT   @                  v=spf1 include:_spf.mx.cloudflare.net ~all</div>
          <div>MX    send               feedback-smtp.&lt;region&gt;.amazonses.com（Resend 提供）</div>
          <div>TXT   send               v=spf1 include:amazonses.com ~all（Resend 提供）</div>
          <div>TXT   resend._domainkey  p=MIGfMA0...（Resend 提供的 DKIM 公钥）</div>
          <div>TXT   _dmarc             v=DMARC1; p=quarantine; rua=mailto:admin@你的域名; adkim=r; aspf=r</div>
        </div>
      </Group>

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={`域名设置 · ${editing?.name}`}
        width={600}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setEditing(null)}>
              取消
            </button>
            <button
              className="btn btn-primary"
              onClick={async () => {
                if (!editing) return;
                await api
                  .patch(`/settings/domains/${editing.id}`, { is_active: !!editing.is_active, signature_html: editing.signature_html, catch_all_mailbox_id: editing.catch_all_mailbox_id })
                  .catch((e) => toast(e.message, 'error'));
                setEditing(null);
                reload();
              }}
            >
              保存
            </button>
          </>
        }
      >
        {editing && (
          <>
            <Row first label="启用收信" hint="停用后，该域名的未知地址来信将不再投递">
              <Switch on={!!editing.is_active} onChange={(v) => setEditing({ ...editing, is_active: v ? 1 : 0 })} />
            </Row>
            <div className="mt-3">
              <Field label="Catch-all 投递邮箱" hint="发往该域名下不存在地址的邮件将投递到这里">
                <select className="input" value={editing.catch_all_mailbox_id || ''} onChange={(e) => setEditing({ ...editing, catch_all_mailbox_id: e.target.value || null })}>
                  <option value="">不设置（未知地址直接拒信）</option>
                  {boxes.data?.mailboxes
                    .filter((m) => !m.alias_of)
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.address}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label="域名默认签名（HTML）" hint="所有成员都可在写信台插入该签名">
                <textarea className="input font-mono !text-[12.5px]" rows={5} value={editing.signature_html} onChange={(e) => setEditing({ ...editing, signature_html: e.target.value })} />
              </Field>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
