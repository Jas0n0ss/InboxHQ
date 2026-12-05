import {
  Archive,
  ChevronsUpDown,
  Contact,
  Download,
  FileEdit,
  HardDrive,
  Inbox,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  OctagonAlert,
  PenSquare,
  Send,
  Settings,
  Star,
  Sun,
  Trash2,
  UserRoundCog,
  Tag,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { usePwaInstall } from '../lib/pwa';
import { useApp } from '../lib/store';
import { useTheme } from '../lib/theme';
import { Menu, MenuItem, MenuSep, Segmented } from './ui';

function NavItem({ icon, label, active, count, onClick }: { icon: ReactNode; label: string; active?: boolean; count?: number; onClick: () => void }) {
  return (
    <div className={`nav-item ${active ? 'active' : ''}`} onClick={onClick} role="link" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onClick()}>
      {icon}
      <span className="flex-1 truncate">{label}</span>
      {!!count && <span className={`t-caption font-semibold ${active ? 'text-accent' : 'text-fg-2'}`}>{count}</span>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-4">
      <div className="t-caption mb-1 px-2.5 font-semibold text-fg-3">{title}</div>
      {children}
    </div>
  );
}

export default function Sidebar({ route }: { route: string[] }) {
  const { user, appName, counts, logout, openComposer, dataVersion } = useApp();
  const { pref, setPref } = useTheme();
  const { canInstall, installed, install } = usePwaInstall();
  const [section, sub] = route;
  const folder = section === 'mail' || !section ? sub || 'inbox' : '';
  const go = (f: string) => navigate(`mail/${f}`);
  const [labels, setLabels] = useState<{ name: string; n: number }[]>([]);
  useEffect(() => {
    api.get<{ labels: { name: string; n: number }[] }>('/threads/labels').then((r) => setLabels(r.labels)).catch(() => {});
  }, [dataVersion]);

  return (
    <aside className="glass hairline-r flex h-full w-[248px] flex-col pt-3">
      {/* 品牌 + 当前登录账号（位于 InboxHQ 正下方） */}
      <div className="px-3">
        <Menu
          width={232}
          trigger={() => (
            <button className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left hover:bg-hover" aria-label="账号菜单">
              <img src="/favicon.svg" alt="" className="h-9 w-9 flex-none rounded-[10px] shadow-sm" />
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-bold leading-tight tracking-tight">{appName}</div>
                <div className="t-footnote mt-0.5 flex items-center gap-1.5 text-fg-2">
                  <span className="status-dot flex-none" title="在线" />
                  <span className="truncate">{user?.email}</span>
                </div>
              </div>
              <ChevronsUpDown size={14} className="flex-none text-fg-3" />
            </button>
          )}
        >
          {(close) => (
            <>
              <div className="px-2.5 py-2">
                <div className="t-footnote font-semibold">{user?.name || user?.email}</div>
                <div className="t-caption text-fg-2">{user?.email} · {user?.role === 'admin' ? '管理员' : '成员'}</div>
              </div>
              <MenuSep />
              <MenuItem icon={<UserRoundCog size={14} />} onClick={() => (close(), navigate('settings/general'))}>账号设置</MenuItem>
              <MenuItem icon={<KeyRound size={14} />} onClick={() => (close(), navigate('settings/apikeys'))}>API Key</MenuItem>
              <MenuSep />
              <MenuItem icon={<ChevronsUpDown size={14} />} onClick={() => (close(), logout())}>切换账号</MenuItem>
              <MenuItem icon={<LogOut size={14} />} danger onClick={() => (close(), logout())}>退出登录</MenuItem>
            </>
          )}
        </Menu>

        <button className="btn btn-primary mt-3 !h-9 w-full" onClick={() => openComposer()}>
          <PenSquare size={15} /> 写邮件
        </button>
      </div>

      <nav className="scroll mt-2 flex-1 px-3 pb-3">
        <Section title="邮件">
          <NavItem icon={<Inbox size={15} />} label="收件箱" active={folder === 'inbox'} count={counts.inbox} onClick={() => go('inbox')} />
          <NavItem icon={<Star size={15} />} label="星标" active={folder === 'starred'} onClick={() => go('starred')} />
          <NavItem icon={<Send size={15} />} label="已发送" active={folder === 'sent'} onClick={() => go('sent')} />
          <NavItem icon={<FileEdit size={15} />} label="草稿" active={folder === 'drafts'} count={counts.drafts} onClick={() => go('drafts')} />
          <NavItem icon={<Archive size={15} />} label="归档" active={folder === 'archive'} onClick={() => go('archive')} />
          <NavItem icon={<OctagonAlert size={15} />} label="垃圾邮件" active={folder === 'spam'} count={counts.spam} onClick={() => go('spam')} />
          <NavItem icon={<Trash2 size={15} />} label="垃圾箱" active={folder === 'trash'} onClick={() => go('trash')} />
        </Section>

        {labels.length > 0 && (
          <Section title="标签">
            {labels.map((l) => (
              <NavItem key={l.name} icon={<Tag size={15} />} label={l.name} count={l.n} active={folder === `label:${l.name}`} onClick={() => go(`label:${l.name}`)} />
            ))}
          </Section>
        )}

        <Section title="工作台">
          <NavItem icon={<Contact size={15} />} label="通讯录" active={section === 'contacts'} onClick={() => navigate('contacts')} />
          <NavItem icon={<HardDrive size={15} />} label="R2 云盘" active={section === 'drive'} onClick={() => navigate('drive')} />
          <NavItem icon={<Settings size={15} />} label="设置" active={section === 'settings'} onClick={() => navigate('settings/general')} />
        </Section>
      </nav>

      {canInstall && !installed && (
        <button
          className="hairline-t flex w-full items-center gap-2 px-4 py-2.5 text-left text-[12px] font-medium text-accent transition-colors hover:bg-hover"
          onClick={() => void install()}
        >
          <Download size={14} /> 安装到桌面
        </button>
      )}

      <div className="hairline-t flex items-center justify-between px-4 py-2.5">
        <span className="t-caption text-fg-3">外观</span>
        <Segmented
          value={pref}
          onChange={setPref}
          options={[
            { value: 'light', label: <Sun size={13} />, title: '浅色' },
            { value: 'dark', label: <Moon size={13} />, title: '深色' },
            { value: 'system', label: <Monitor size={13} />, title: '跟随系统' },
          ]}
        />
      </div>
    </aside>
  );
}
