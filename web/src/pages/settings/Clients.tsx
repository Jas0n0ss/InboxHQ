import { Check, ChevronDown, ChevronRight, Copy, Download, Info, Plus, Search } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Modal, Segmented, Spinner, useAsync, useToast } from '../../components/ui';
import { api, downloadFile } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface ClientConfig {
  enabled: boolean;
  host: string | null;
  ports: { imap: number; smtp: number; submission: number };
  username: string;
  /** 网关健康状态（仅管理员） */
  health: { ok: boolean; fails: number; checkedAt: number; since: number; error: string | null } | null;
}

interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  is_active: number;
}

function UserPicker({ users, value, onChange }: { users: AdminUser[]; value: string; onChange: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const selected = users.find((u) => u.id === value);
  const filtered = users.filter((u) => {
    const q = query.trim().toLowerCase();
    return !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
  });

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="w-full">
      <button
        type="button"
        className="input !h-auto min-h-9 w-full text-left"
        aria-label="选择用户"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {selected ? (
          <span className="flex min-w-0 items-center gap-2 py-0.5">
            <span className="flex size-6 flex-none items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">
              {(selected.name || selected.email).slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{selected.name || selected.email}</span>
              <span className="block truncate text-[11px] text-fg-3">{selected.email}</span>
            </span>
            <ChevronDown size={14} className={`flex-none text-fg-3 transition-transform ${open ? 'rotate-180' : ''}`} />
          </span>
        ) : (
          <span className="flex items-center justify-between py-0.5 text-fg-3">
            选择用户 <ChevronDown size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
          </span>
        )}
      </button>

      {/* 内联展开在输入框下方，避免浮层遮住下面的用户名/服务器设置 */}
      {open && (
        <div className="mt-2 w-full overflow-hidden rounded-xl border border-line bg-[var(--surface-solid)] shadow-lg">
          <div className="relative border-b border-line p-1.5">
            <Search size={13} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-fg-3" />
            <input
              autoFocus
              className="input !h-8 !pl-8 !text-[12.5px]"
              placeholder="搜索姓名或邮箱"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="scroll max-h-[280px] overflow-y-auto p-1">
            {filtered.map((u) => (
              <button
                key={u.id}
                type="button"
                className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors ${
                  u.id === value ? 'bg-accent-soft' : 'hover:bg-hover'
                }`}
                onClick={() => {
                  onChange(u.id);
                  setQuery('');
                  setOpen(false);
                }}
              >
                <span className="flex size-7 flex-none items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">
                  {(u.name || u.email).slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{u.name || u.email}</span>
                  <span className="block truncate text-[11px] text-fg-3">{u.email}</span>
                </span>
                {!u.is_active && <span className="badge text-danger">已停用</span>}
                <span className="badge">{u.role === 'admin' ? '管理员' : '成员'}</span>
                {u.id === value && <Check size={14} className="flex-none text-accent" />}
              </button>
            ))}
            {!filtered.length && <div className="px-3 py-6 text-center text-[12.5px] text-fg-3">没有匹配的用户</div>}
          </div>
        </div>
      )}
    </div>
  );
}

export function MailClients() {
  const toast = useToast();
  const { user } = useApp();
  const { data } = useAsync(() => api.get<ClientConfig>('/sync/client-config'), []);
  const { data: userData, error: usersError } = useAsync<{ users: AdminUser[] } | null>(
    () => (user?.role === 'admin' ? api.get<{ users: AdminUser[] }>('/settings/users') : Promise.resolve(null)),
    [user?.role],
  );
  const [created, setCreated] = useState<string | null>(null);
  const [createdFor, setCreatedFor] = useState('');
  const [targetId, setTargetId] = useState(user?.id || '');
  useEffect(() => {
    if (user && !targetId) setTargetId(user.id);
  }, [user, targetId]);
  const users = userData?.users || [];
  const target = users.find((u) => u.id === targetId);
  const targetEmail = target?.email || data?.username || user?.email || '';

  if (!data) {
    return (
      <div className="flex justify-center p-8">
        <Spinner />
      </div>
    );
  }
  const host = data.host || '（网关未部署）';
  const copy = (v: string) => navigator.clipboard.writeText(v).then(() => toast('已复制', 'success'));
  const Val = ({ v }: { v: string }) => (
    <button className="flex items-center gap-1.5 font-mono text-[13px] text-fg-2 hover:text-fg" onClick={() => copy(v)} title="复制">
      {v}
      <Copy size={13} />
    </button>
  );

  async function createPassword() {
    const device = prompt('这个密码给哪台设备用？（用于区分，可随时吊销）', 'iPhone 邮件');
    if (!device) return;
    try {
      const r = await api.post<{ key: string; email?: string }>('/settings/api-keys', {
        name: `邮件客户端：${device}`,
        scope: 'mail',
        userId: target?.id || user?.id,
      });
      setCreated(r.key);
      setCreatedFor(r.email || targetEmail);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      {!data.enabled && (
        <div className="card mb-5 rounded-2xl p-4 text-[13px] text-fg-2">
          IMAP / SMTP 网关还没有部署。部署后在 Worker 环境变量里设置 <code>MAIL_CLIENT_HOST</code>，这里会显示服务器地址，客户端也能自动识别。部署方法见仓库里的 DEPLOY.md。
        </div>
      )}
      {data.health && (
        <div className={`card mb-5 flex items-start gap-2.5 rounded-2xl p-4 text-[13px] ${data.health.ok ? 'text-fg-2' : 'text-danger'}`}>
          <span className={`mt-1.5 h-2 w-2 flex-none rounded-full ${data.health.ok ? 'bg-success' : 'bg-danger'}`} />
          <span>
            {data.health.ok
              ? `网关运行正常，${formatTime(data.health.since)} 起持续可用。每 5 分钟检查一次，连续失败 3 次会发邮件给管理员。`
              : `网关从 ${formatTime(data.health.since)} 起无法访问（${data.health.error}），邮件客户端可能收发不了邮件。`}
            <span className="text-fg-3"> 最近检查：{formatTime(data.health.checkedAt)}</span>
          </span>
        </div>
      )}
      <Group
        title="客户端密码"
        desc={
          user?.role === 'admin'
            ? '为任意用户生成客户端密码。客户端登录时用户名填该用户的邮箱，密码填这里生成的密码（不是网页登录密码）；每台设备单独一个，丢失设备时在「API Key」里吊销。'
            : '在 Outlook、iPhone 邮件、Gmail App 等客户端里登录时，用户名填邮箱地址，密码填这里生成的客户端密码（不是网页登录密码）。每台设备单独生成一个，丢失设备时在「API Key」里吊销即可。'
        }
        action={
          <button className="btn btn-primary !h-7" onClick={createPassword}>
            <Plus size={14} /> 生成客户端密码
          </button>
        }
      >
        {user?.role === 'admin' && (
          <Row first label="为谁生成" hint="从全部用户中选择；生成后密码只显示一次，请交给对应用户">
            {userData ? (
              <UserPicker users={users} value={target?.id || targetId} onChange={setTargetId} />
            ) : usersError ? (
              <span className="text-[12px] text-danger">用户列表加载失败：{usersError}</span>
            ) : (
              <span className="text-[12px] text-fg-3">正在加载用户…</span>
            )}
          </Row>
        )}
        <Row first={user?.role !== 'admin'} label="用户名" hint="所有客户端都填完整邮箱地址">
          <Val v={targetEmail} />
        </Row>
        <Row label="密码" hint="点击右上角生成，只显示一次" />
      </Group>

      <Group title="服务器设置" desc="客户端无法自动识别时，按下面的信息手动填写">
        <Row first label="收件服务器（IMAP）" hint={`端口 ${data.ports.imap}，SSL/TLS`}>
          <Val v={host} />
        </Row>
        <Row label="发件服务器（SMTP）" hint={`端口 ${data.ports.smtp}（SSL/TLS），或 ${data.ports.submission}（STARTTLS）；需要身份验证，与收件服务器使用相同的用户名和密码`}>
          <Val v={host} />
        </Row>
      </Group>

      <ClientGuide host={host} username={targetEmail} ports={data.ports} enabled={data.enabled} />

      <Group title="说明">
        <div className="space-y-1.5 p-4 text-[13px] text-fg-2">
          <p>文件夹对应关系：收件箱、已发送、草稿、归档、垃圾邮件、垃圾箱，与网页版保持同步。</p>
          <p>在客户端里移动或删除一封邮件，会移动它所在的整个会话；已读、星标会同步到网页版。</p>
          <p>新邮件大约 5 秒内推送到客户端。从客户端发出的邮件会出现在网页版的「已发送」里。</p>
        </div>
      </Group>

      <Modal
        open={!!created}
        onClose={() => setCreated(null)}
        title="客户端密码已生成"
        footer={
          <button className="btn btn-primary" onClick={() => setCreated(null)}>
            我已保存
          </button>
        }
      >
        <p className="mb-3 text-[13px] text-fg-2">
          请立即在客户端中填入，关闭后无法再次查看{createdFor ? `。账号：${createdFor}` : ''}。
        </p>
        <button className="code-view w-full break-all rounded-xl p-3 text-left font-mono text-[13px]" onClick={() => created && copy(created)}>
          {created}
        </button>
      </Modal>
    </>
  );
}

type GuideKey = 'ios' | 'mac' | 'outlook' | 'outlook-mobile' | 'gmail' | 'thunderbird';

/** 菜单路径：设置 › 邮件 › 账户 */
function MenuPath({ items }: { items: string[] }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1 align-baseline font-medium text-fg">
      {items.map((it, i) => (
        <span key={i} className="inline-flex items-center gap-x-1">
          {i > 0 && <ChevronRight size={12} className="text-fg-3" />}
          {it}
        </span>
      ))}
    </span>
  );
}

function ClientGuide({ host, username, ports, enabled }: { host: string; username: string; ports: ClientConfig['ports']; enabled: boolean }) {
  const toast = useToast();
  const [tab, setTab] = useState<GuideKey>('ios');
  const V = ({ children }: { children: string }) => (
    <button
      type="button"
      title="点击复制"
      onClick={() => navigator.clipboard.writeText(children).then(() => toast('已复制', 'success'))}
      className="mx-0.5 inline-flex items-center rounded-md bg-surface-2 px-1.5 align-baseline font-mono text-[12px] leading-5 text-fg transition-colors hover:bg-accent-soft hover:text-accent"
    >
      {children}
    </button>
  );
  const P = ({ children }: { children: string }) => <MenuPath items={children.split(' > ')} />;
  const pwd = <span className="font-medium text-fg">客户端密码</span>;

  const guides: Record<GuideKey, { label: string; profile?: boolean; steps: ReactNode[]; note?: ReactNode }> = {
    ios: {
      label: 'iPhone / iPad',
      profile: true,
      steps: [
        <>打开 <P>{'设置 > App > 邮件 > 邮件账户'}</P>，点「添加账户」，选「其他」再选「添加邮件账户」。</>,
        <>电子邮件填 <V>{username}</V>，密码填{pwd}，点「下一页」。</>,
        <>顶部选 IMAP。收件和发件服务器的主机名都填 <V>{host}</V>，用户名都填 <V>{username}</V>，密码都填{pwd}。</>,
        <>点「下一页」，验证通过后存储。iOS 会自动使用 SSL，端口不用改。</>,
      ],
      note: <>iOS 17 及更早版本的入口在 <P>{'设置 > 邮件 > 账户'}</P>。</>,
    },
    mac: {
      label: 'Mac 邮件',
      profile: true,
      steps: [
        <>打开「邮件」App，在菜单栏选 <P>{'邮件 > 添加账户'}</P>，选「其他邮件账户」。</>,
        <>填入电子邮件 <V>{username}</V> 和{pwd}，点「登录」。</>,
        <>提示无法验证时会展开更多选项：账户类型选 IMAP，收件和发件服务器都填 <V>{host}</V>。</>,
        <>再次点「登录」完成。</>,
      ],
      note: <>仍然失败时，到 <P>{'邮件 > 设置 > 账户 > 服务器设置'}</P>，关闭「自动管理连接设置」，收件端口填 {ports.imap}、发件端口填 {ports.smtp}，并勾选 TLS/SSL。</>,
    },
    outlook: {
      label: 'Outlook 电脑版',
      steps: [
        <>新版 Outlook 打开 <P>{'设置 > 账户 > 添加账户'}</P>；经典版打开 <P>{'文件 > 添加账户'}</P>。</>,
        <>输入 <V>{username}</V>。经典版先点「高级选项」，勾选「让我手动设置我的账户」。</>,
        <>账户类型选 IMAP。</>,
        <>收件服务器 <V>{host}</V>，端口 {ports.imap}，加密 SSL/TLS；发件服务器 <V>{host}</V>，端口 {ports.smtp}，加密 SSL/TLS。</>,
        <>密码填{pwd}，点「连接」。</>,
      ],
      note: <>新版 Outlook 可能提示账户数据会经 Microsoft 云同步，这是 Outlook 自身的机制，继续即可。</>,
    },
    'outlook-mobile': {
      label: 'Outlook 手机版',
      steps: [
        <>点左上角头像，再点「添加账户」，选「添加电子邮件账户」。</>,
        <>输入 <V>{username}</V> 并继续。出现账户类型时选 IMAP，它可能在「手动设置账户」里。</>,
        <>打开「高级设置」：IMAP 和 SMTP 主机名都填 <V>{host}</V>，用户名都填 <V>{username}</V>，密码都填{pwd}。</>,
        <>点右上角的勾号完成。</>,
      ],
    },
    gmail: {
      label: 'Gmail App',
      steps: [
        <>点右上角头像，选「添加另一个账号」，再选「其他」。</>,
        <>输入 <V>{username}</V>，点「手动设置」，类型选「个人（IMAP）」，密码填{pwd}。</>,
        <>接收服务器填 <V>{host}</V>，端口 {ports.imap}，安全类型 SSL/TLS。</>,
        <>外发服务器填 <V>{host}</V>，端口 {ports.smtp}，安全类型 SSL/TLS，开启「需要登录」，用户名和密码同上。</>,
      ],
      note: <>iOS 版 Gmail App 不支持添加 IMAP 账户，iPhone 上请用自带的邮件或 Outlook。</>,
    },
    thunderbird: {
      label: 'Thunderbird',
      steps: [
        <>打开 <P>{'账户设置 > 账户操作 > 添加邮件账户'}</P>。</>,
        <>填入电子邮件 <V>{username}</V> 和{pwd}，点「继续」。</>,
        <>Thunderbird 会自动找到 <V>{host}</V> 的设置，确认后点「完成」。</>,
      ],
      note: <>没有自动识别时点「手动配置」，按上方「服务器设置」填写。</>,
    },
  };
  const g = guides[tab];

  return (
    <Group title="添加到邮件 App" desc="选择你使用的 App，按步骤操作。灰底的内容点一下就能复制">
      <div className="scroll overflow-x-auto px-4 pb-1 pt-4">
        <Segmented value={tab} onChange={setTab} options={(Object.keys(guides) as GuideKey[]).map((k) => ({ value: k, label: guides[k].label }))} />
      </div>

      {g.profile && (
        <div className="mx-4 mt-4 flex items-center gap-3 rounded-xl bg-accent-soft px-4 py-3">
          <Download size={18} className="shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-medium">推荐：用描述文件一键添加</div>
            <div className="t-footnote mt-0.5 text-fg-2">下载后到「设置 › 已下载的描述文件」安装，输入客户端密码即可，不用看下面的步骤</div>
          </div>
          <button
            className="btn btn-primary !h-7 shrink-0"
            disabled={!enabled}
            onClick={() => downloadFile('/sync/mobileconfig', 'inboxhq.mobileconfig').catch((e) => toast(e.message, 'error'))}
          >
            下载
          </button>
        </div>
      )}

      <ol className="px-4 pb-2 pt-4">
        {g.steps.map((step, i) => (
          <li key={i} className="relative flex gap-3.5 pb-4">
            {i < g.steps.length - 1 && <span aria-hidden className="absolute bottom-0 left-[11px] top-7 w-px bg-line" />}
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[12px] font-semibold tabular-nums text-accent">{i + 1}</span>
            <p className="min-w-0 flex-1 pt-0.5 text-[13.5px] leading-6 text-fg-2">{step}</p>
          </li>
        ))}
      </ol>

      {g.note && (
        <div className="hairline-t flex gap-2.5 px-4 py-3 text-[12.5px] leading-5 text-fg-2">
          <Info size={14} className="mt-0.5 shrink-0 text-fg-3" />
          <div>{g.note}</div>
        </div>
      )}
    </Group>
  );
}
