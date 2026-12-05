import { AtSign, Bot, Filter, Globe, KeyRound, LockKeyhole, Palette, PenSquare, ShieldCheck, Smartphone, Users } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { navigate } from '../lib/router';
import { useApp } from '../lib/store';
import { General } from './settings/General';
import { JunkSettings } from './settings/Junk';
import { AISettings } from './settings/AI';
import { Signatures } from './settings/Signatures';
import { RulesSettings } from './settings/Rules';
import { Domains } from './settings/Domains';
import { Mailboxes } from './settings/Mailboxes';
import { UsersAdmin } from './settings/Users';
import { ApiKeys } from './settings/ApiKeys';
import { MailClients } from './settings/Clients';
import { MfaSettings } from './settings/Mfa';

const TABS = [
  { id: 'general', label: '通用', icon: <Palette size={15} /> },
  { id: 'ai', label: 'AI 助手', icon: <Bot size={15} /> },
  { id: 'signatures', label: '签名', icon: <PenSquare size={15} /> },
  { id: 'rules', label: '规则与自动回复', icon: <Filter size={15} /> },
  { id: 'junk', label: '垃圾邮件与安全', icon: <ShieldCheck size={15} /> },
  { id: 'mfa', label: '两步验证', icon: <LockKeyhole size={15} /> },
  { id: 'domains', label: '域名', icon: <Globe size={15} />, admin: true },
  { id: 'mailboxes', label: '邮箱与别名', icon: <AtSign size={15} />, admin: true },
  { id: 'users', label: '用户', icon: <Users size={15} />, admin: true },
  { id: 'clients', label: '邮件客户端', icon: <Smartphone size={15} /> },
  { id: 'apikeys', label: 'API Key', icon: <KeyRound size={15} /> },
];

export default function Settings({ tab }: { tab: string }) {
  const { user } = useApp();
  const tabs = TABS.filter((t) => !t.admin || user?.role === 'admin');
  const current = tabs.find((t) => t.id === tab) ? tab : 'general';
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    navRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="glass hairline-b px-2 pb-0 pt-3.5 md:px-6">
        <h2 className="t-title mb-2.5 pl-10 md:pl-0">设置</h2>
        {/* 手机上标签横向滑动，当前标签自动滚到可见位置 */}
        <nav ref={navRef} className="no-scrollbar -mb-px flex gap-1 overflow-x-auto" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={current === t.id}
              className={`flex h-9 flex-none items-center gap-1.5 border-b-2 px-3 text-[13px] font-medium ${current === t.id ? 'border-accent text-accent' : 'border-transparent text-fg-2 hover:text-fg'}`}
              onClick={() => navigate(`settings/${t.id}`)}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </nav>
      </header>
      <div className="scroll min-h-0 flex-1">
        <div className="mx-auto max-w-[880px] px-4 py-6 md:px-8">
          {current === 'general' && <General />}
          {current === 'ai' && <AISettings />}
          {current === 'signatures' && <Signatures />}
          {current === 'rules' && <RulesSettings />}
          {current === 'junk' && <JunkSettings />}
          {current === 'mfa' && <MfaSettings />}
          {current === 'domains' && <Domains />}
          {current === 'mailboxes' && <Mailboxes />}
          {current === 'users' && <UsersAdmin />}
          {current === 'clients' && <MailClients />}
          {current === 'apikeys' && <ApiKeys />}
        </div>
      </div>
    </div>
  );
}
