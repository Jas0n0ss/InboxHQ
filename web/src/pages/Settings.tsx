import { Activity, AtSign, Bot, Filter, Globe, KeyRound, LockKeyhole, Palette, PenSquare, ShieldCheck, Smartphone, Users } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { navigate } from '../lib/router';
import { useApp } from '../lib/store';
import { General } from './settings/General';
import { AISettings } from './settings/AI';
import { Signatures } from './settings/Signatures';
import { RulesSettings } from './settings/Rules';
import { JunkSettings } from './settings/Junk';
import { Domains } from './settings/Domains';
import { Mailboxes } from './settings/Mailboxes';
import { UsersAdmin } from './settings/Users';
import { ApiKeys } from './settings/ApiKeys';
import { MailClients } from './settings/Clients';
import { MfaSettings, SsoLink } from './settings/Mfa';
import { ServiceStatus } from './settings/Status';

type Tab = {
  id: string;
  label: string;
  desc: string;
  icon: ReactNode;
  group: 'account' | 'admin';
  admin?: boolean;
};

const TABS: Tab[] = [
  { id: 'general', label: '通用', desc: '外观、壁纸、通知与使用偏好', icon: <Palette size={16} />, group: 'account' },
  { id: 'ai', label: 'AI 助手', desc: '模型来源、分类与自动处理', icon: <Bot size={16} />, group: 'account' },
  { id: 'signatures', label: '签名', desc: '按发件地址配置默认签名', icon: <PenSquare size={16} />, group: 'account' },
  { id: 'rules', label: '规则与自动回复', desc: '收件规则与休假自动回复', icon: <Filter size={16} />, group: 'account' },
  { id: 'junk', label: '垃圾邮件与安全', desc: '拦截名单、安全发件人与保留策略', icon: <ShieldCheck size={16} />, group: 'account' },
  { id: 'mfa', label: '两步验证', desc: '登录时的第二步验证与恢复码', icon: <LockKeyhole size={16} />, group: 'account' },
  { id: 'status', label: '服务状态', desc: '核心服务的健康检查、延迟与告警', icon: <Activity size={16} />, group: 'account' },
  { id: 'clients', label: '邮件客户端', desc: 'IMAP / SMTP 地址与客户端配置', icon: <Smartphone size={16} />, group: 'account' },
  { id: 'apikeys', label: 'API Key', desc: '脚本与第三方程序的调用凭据', icon: <KeyRound size={16} />, group: 'account' },
  { id: 'users', label: '用户', desc: '成员、角色与账号状态', icon: <Users size={16} />, group: 'admin', admin: true },
  { id: 'mailboxes', label: '邮箱与别名', desc: '邮箱归属、共享与别名', icon: <AtSign size={16} />, group: 'admin', admin: true },
  { id: 'domains', label: '域名', desc: '域名、DNS 检测与默认签名', icon: <Globe size={16} />, group: 'admin', admin: true },
];

const GROUPS: { id: Tab['group']; label: string }[] = [
  { id: 'account', label: '账户设置' },
  { id: 'admin', label: '管理' },
];

export default function Settings({ tab }: { tab: string }) {
  const { user } = useApp();
  const tabs = TABS.filter((t) => !t.admin || user?.role === 'admin');
  const current = tabs.some((t) => t.id === tab) ? tab : 'general';
  const currentTab = tabs.find((t) => t.id === current) ?? tabs[0];
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    // 手机上的横向标签：把当前项滚到可见区域
    navRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);

  return (
    <div className="flex h-full min-h-0">
      {/* 桌面：左侧分类，右侧具体设置 */}
      <aside className="hairline-r glass hidden w-[224px] flex-none flex-col md:flex">
        <div className="flex-none px-4 pb-2 pt-4">
          <h2 className="t-title">设置</h2>
        </div>
        <nav className="scroll min-h-0 flex-1 px-2 pb-5" aria-label="设置分类">
          {GROUPS.map((group) => {
            const items = tabs.filter((t) => t.group === group.id);
            if (!items.length) return null;
            return (
              <div key={group.id} className="mb-1">
                <div className="t-caption px-3 pb-1 pt-3 text-fg-3">{group.label}</div>
                {items.map((t) => {
                  const active = current === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      className={`mb-0.5 flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium transition-colors ${
                        active ? 'bg-accent-soft text-accent' : 'text-fg-2 hover:bg-hover hover:text-fg'
                      }`}
                      onClick={() => navigate(`settings/${t.id}`)}
                    >
                      <span className="flex-none">{t.icon}</span>
                      <span className="truncate">{t.label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 手机：保留顶部横向标签 */}
        <header className="glass hairline-b px-2 pb-0 pt-3.5 md:hidden">
          <h2 className="t-title mb-2.5 pl-10">设置</h2>
          <nav ref={navRef} className="no-scrollbar -mb-px flex gap-1 overflow-x-auto" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={current === t.id}
                className={`flex h-9 flex-none items-center gap-1.5 border-b-2 px-3 text-[13px] font-medium ${
                  current === t.id ? 'border-accent text-accent' : 'border-transparent text-fg-2 hover:text-fg'
                }`}
                onClick={() => navigate(`settings/${t.id}`)}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </nav>
        </header>

        {/* 桌面：当前分类标题与说明，和内容列左对齐 */}
        <header className="hairline-b hidden flex-none py-3 md:block">
          <div className="mx-auto flex max-w-[880px] items-center justify-between gap-4 px-4 md:px-8">
            <div className="min-w-0">
              <h3 className="t-headline truncate">{currentTab.label}</h3>
              <p className="t-footnote truncate text-fg-2">{currentTab.desc}</p>
            </div>
            {currentTab.admin && <span className="badge flex-none">管理员</span>}
          </div>
        </header>

        <div className="scroll min-h-0 flex-1">
          <div className="mx-auto max-w-[880px] px-4 py-6 md:px-8">
            {current === 'general' && <General />}
            {current === 'ai' && <AISettings />}
            {current === 'signatures' && <Signatures />}
            {current === 'rules' && <RulesSettings />}
            {current === 'junk' && <JunkSettings />}
            {current === 'mfa' && (
              <>
                <MfaSettings />
                <SsoLink />
              </>
            )}
            {current === 'status' && <ServiceStatus />}
            {current === 'domains' && <Domains />}
            {current === 'mailboxes' && <Mailboxes />}
            {current === 'users' && <UsersAdmin />}
            {current === 'clients' && <MailClients />}
            {current === 'apikeys' && <ApiKeys />}
          </div>
        </div>
      </div>
    </div>
  );
}
