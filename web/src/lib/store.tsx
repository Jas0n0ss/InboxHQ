import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { notifyEnabled, showNewMail } from './notify';
import { api, getToken, onUnauthorized, setToken } from './api';
import type { ComposeInit, Mailbox, User } from './types';

interface Counts {
  inbox: number;
  spam: number;
  drafts: number;
  perMailbox: Record<string, number>;
}

interface AppState {
  user: User | null;
  mailboxes: Mailbox[];
  appName: string;
  ready: boolean;
  counts: Counts;
  /** 只显示当前登录邮箱的邮件：登录地址对应的邮箱 ID（找不到时为 'all'） */
  mailboxFilter: string;
  refreshMe: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  login: (token: string) => Promise<void>;
  logout: () => void;
  compose: ComposeInit | null;
  openComposer: (init?: ComposeInit) => void;
  closeComposer: () => void;
  dataVersion: number;
  bump: () => void;
}

const Ctx = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(Ctx);

export function AppProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [appName, setAppName] = useState('InboxHQ');
  const [ready, setReady] = useState(false);
  const [counts, setCounts] = useState<Counts>({ inbox: 0, spam: 0, drafts: 0, perMailbox: {} });
  const [compose, setCompose] = useState<ComposeInit | null>(null);
  const [dataVersion, setDataVersion] = useState(0);

  const refreshMe = useCallback(async () => {
    if (!getToken()) {
      setUser(null);
      setReady(true);
      return;
    }
    try {
      const r = await api.get<{ user: User; mailboxes: Mailbox[]; app: { name: string } }>('/auth/me');
      setUser(r.user);
      setMailboxes(r.mailboxes);
      setAppName(r.app.name);
    } catch {
      setUser(null);
    } finally {
      setReady(true);
    }
  }, []);

  const mailboxFilter = mailboxes.find((m) => !m.alias_of && m.address === user?.email?.toLowerCase())?.id || 'all';

  const refreshCounts = useCallback(async () => {
    if (!getToken()) return;
    try {
      setCounts(await api.get<Counts>(`/threads/counts?mailbox=${encodeURIComponent(mailboxFilter)}`));
    } catch {
      /* ignore */
    }
  }, [mailboxFilter]);

  useEffect(() => {
    refreshMe();
    return onUnauthorized(() => setUser(null));
  }, [refreshMe]);

  const mailboxFilterRef = useRef(mailboxFilter);
  mailboxFilterRef.current = mailboxFilter;
  const appNameRef = useRef(appName);
  appNameRef.current = appName;
  useEffect(() => {
    if (!user) return;
    refreshCounts();
    // 页面可见时每 15 秒取一次轻量的变化标记，有变化才刷新列表；切回页面时立即检查。
    // 开了新邮件通知时，页面在后台也每 60 秒检查一次，收件箱未读数变多就弹通知
    let last = '';
    let lastUnread = -1;
    let lastHidden = 0;
    const check = async () => {
      if (document.hidden) {
        if (!notifyEnabled() || Date.now() - lastHidden < 55_000) return;
        lastHidden = Date.now();
      }
      const r = await api.get<{ state: string }>('/sync/state').catch(() => null);
      if (!r || r.state === last) return;
      if (!last) {
        lastUnread = (await api.get<Counts>(`/threads/counts?mailbox=${encodeURIComponent(mailboxFilterRef.current)}`).catch(() => null))?.inbox ?? -1;
      } else {
        const c = await api.get<Counts>(`/threads/counts?mailbox=${encodeURIComponent(mailboxFilterRef.current)}`).catch(() => null);
        if (c) {
          setCounts(c);
          if (document.hidden && lastUnread >= 0 && c.inbox > lastUnread) showNewMail(c.inbox - lastUnread, appNameRef.current);
          lastUnread = c.inbox;
        }
        setDataVersion((v) => v + 1);
      }
      last = r.state;
    };
    check();
    const t = setInterval(check, 15_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', check);
    };
  }, [user, refreshCounts]);

  const unread = counts.inbox;
  useEffect(() => {
    document.title = unread ? `(${unread}) ${appName}` : appName;
  }, [unread, appName]);

  const value: AppState = {
    user,
    mailboxes,
    appName,
    ready,
    counts,
    mailboxFilter,
    refreshMe,
    refreshCounts,
    login: async (token) => {
      setToken(token);
      await refreshMe();
    },
    logout: () => {
      setToken(null);
      setUser(null);
      setCompose(null);
      window.location.hash = '';
    },
    compose,
    openComposer: (init = {}) => setCompose({ ...init }),
    closeComposer: () => setCompose(null),
    dataVersion,
    bump: () => {
      setDataVersion((v) => v + 1);
      refreshCounts();
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
