import { AtSign, Lock, Mail, ShieldCheck, User } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { Spinner } from '../components/ui';

export default function Login() {
  const { login, appName } = useApp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [reg, setReg] = useState<{ registration: boolean; domains: string[] } | null>(null);
  const [name, setName] = useState('');
  const [local, setLocal] = useState('');
  const [domain, setDomain] = useState('');
  const [confirm, setConfirm] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);

  useEffect(() => {
    api
      .get<{ registration: boolean; domains: string[] }>('/auth/config')
      .then((r) => {
        setReg(r);
        if (r.domains.length) setDomain(r.domains[0]);
      })
      .catch(() => setReg(null));
  }, []);

  function switchMode(m: 'login' | 'register') {
    setMode(m);
    setError('');
    setPassword('');
    setConfirm('');
    setChallenge(null);
    setCode('');
    setRecovery(false);
  }

  function backToPassword() {
    setChallenge(null);
    setCode('');
    setRecovery(false);
    setError('');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');

    // 第二步：用 challenge 换会话，验证码错误不会退回密码步骤
    if (challenge) {
      setBusy(true);
      try {
        const r = await api.post<{ token: string }>('/auth/mfa/login', { challenge, code: code.trim() });
        await login(r.token);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }

    if (mode === 'register' && password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      if (mode === 'login') {
        const r = await api.post<{ token?: string; mfa?: boolean; challenge?: string }>('/auth/login', { email, password });
        if (r.mfa && r.challenge) {
          setChallenge(r.challenge);
          setCode('');
          setPassword('');
          return;
        }
        if (!r.token) throw new Error('登录响应缺少凭据，请稍后重试');
        await login(r.token);
      } else {
        const r = await api.post<{ token: string }>('/auth/register', { email: `${local.trim().toLowerCase()}@${domain}`, password, name });
        await login(r.token);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex h-full items-center justify-center overflow-hidden p-6">
      {/* 柔和的背景光晕，给毛玻璃提供层次 */}
      <div className="pointer-events-none absolute -left-32 -top-32 h-[420px] w-[420px] rounded-full bg-[#5ac8fa]/25 blur-3xl dark:bg-[#0a84ff]/20" />
      <div className="pointer-events-none absolute -bottom-40 -right-20 h-[460px] w-[460px] rounded-full bg-[#af52de]/15 blur-3xl dark:bg-[#5e5ce6]/15" />

      <form onSubmit={submit} className="elevated anim-pop relative w-full max-w-[360px] rounded-[22px] px-8 pb-8 pt-9">
        <img src="/favicon.svg" alt="" className="mx-auto mb-4 h-14 w-14 rounded-[14px] shadow-lg" />
        <h1 className="t-title text-center">{appName}</h1>
        <p className="t-footnote mb-7 mt-1.5 text-center text-fg-2">{challenge ? '输入验证器中的 6 位验证码' : mode === 'login' ? '登录你的邮件与文件工作台' : '创建一个新的邮箱账号'}</p>

        {mode === 'login' ? (
          challenge ? (
            <>
              <div className="mb-4 flex items-center gap-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
                <ShieldCheck size={16} className="flex-none text-accent" />
                <div className="min-w-0">
                  <div className="text-[13px] font-medium">两步验证</div>
                  <div className="t-caption truncate text-fg-3">{email}</div>
                </div>
              </div>
              <label className="relative mb-2 block">
                <ShieldCheck size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
                <input
                  className={`input !h-10 !pl-9 ${recovery ? 'font-mono tracking-[0.12em] uppercase' : 'tracking-[0.3em]'}`}
                  inputMode={recovery ? 'text' : 'numeric'}
                  autoComplete="one-time-code"
                  enterKeyHint="done"
                  placeholder={recovery ? '恢复码 xxxxx-xxxxx' : '6 位验证码'}
                  value={code}
                  onChange={(e) => setCode(recovery ? e.target.value.toUpperCase() : e.target.value.replace(/\D/g, '').slice(0, 6))}
                  maxLength={recovery ? 11 : 6}
                  aria-label={recovery ? '恢复码' : '验证码'}
                  required
                  autoFocus
                />
              </label>
              <div className="mb-4 flex items-center justify-between">
                <button type="button" className="t-footnote text-accent hover:underline" onClick={() => (setRecovery((v) => !v), setCode(''))}>
                  {recovery ? '使用验证器验证码' : '使用恢复码'}
                </button>
                <button type="button" className="t-footnote text-fg-2 hover:text-fg" onClick={backToPassword}>
                  返回
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="relative mb-3 block">
                <Mail size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
                <input className="input !h-10 !pl-9" type="email" autoComplete="username" placeholder="邮箱地址" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
              </label>
              <label className="relative mb-4 block">
                <Lock size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
                <input className="input !h-10 !pl-9" type="password" autoComplete="current-password" placeholder="密码" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </label>
            </>
          )
        ) : (
          <>
            <label className="relative mb-3 block">
              <User size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
              <input className="input !h-10 !pl-9" autoComplete="name" placeholder="姓名（可选）" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </label>
            <div className="mb-3 flex items-center gap-1.5">
              <label className="relative block min-w-0 flex-1">
                <AtSign size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
                <input
                  className="input !h-10 !pl-9"
                  autoComplete="username"
                  placeholder="邮箱名"
                  value={local}
                  onChange={(e) => setLocal(e.target.value.replace(/\s/g, ''))}
                  pattern="[A-Za-z0-9._\-]+"
                  title="字母、数字、点、下划线和连字符"
                  required
                />
              </label>
              {reg && reg.domains.length > 1 ? (
                <select className="input !h-10 !w-auto shrink-0" value={domain} onChange={(e) => setDomain(e.target.value)} aria-label="域名">
                  {reg.domains.map((d) => (
                    <option key={d} value={d}>
                      @{d}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="shrink-0 text-[14px] text-fg-2">@{domain}</span>
              )}
            </div>
            <label className="relative mb-3 block">
              <Lock size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
              <input className="input !h-10 !pl-9" type="password" autoComplete="new-password" placeholder="密码（至少 8 位）" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required />
            </label>
            <label className="relative mb-4 block">
              <Lock size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-3" />
              <input className="input !h-10 !pl-9" type="password" autoComplete="new-password" placeholder="再次输入密码" minLength={8} value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
            </label>
          </>
        )}

        {error && <div className="t-footnote mb-3 text-center text-danger" role="alert">{error}</div>}
        <button
          className="btn btn-primary !h-10 w-full !text-[14px]"
          disabled={busy || (!!challenge && (recovery ? code.trim().length < 9 : code.length !== 6))}
        >
          {busy ? <Spinner size={16} className="!text-white" /> : challenge ? '验证并登录' : mode === 'login' ? '登录' : '注册并登录'}
        </button>
        {!challenge && (reg?.registration ? (
          <p className="t-footnote mt-6 text-center text-fg-2">
            {mode === 'login' ? '还没有账号？' : '已有账号？'}
            <button type="button" className="ml-1 font-medium text-accent hover:underline" onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}>
              {mode === 'login' ? '注册' : '登录'}
            </button>
          </p>
        ) : (
          <p className="t-caption mt-6 text-center text-fg-3">账号由管理员统一创建，如需开通请联系管理员</p>
        ))}
      </form>
    </div>
  );
}
