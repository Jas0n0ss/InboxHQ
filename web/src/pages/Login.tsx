import { AtSign, Building2, Lock, Mail, ShieldCheck, User } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { Field, Modal, Spinner } from '../components/ui';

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
  const [providers, setProviders] = useState<{ id: string; name: string; kind: 'oidc' | 'ldap' }[]>([]);
  const [ldapProvider, setLdapProvider] = useState<{ id: string; name: string } | null>(null);
  const [ldapUser, setLdapUser] = useState('');
  const [ldapPass, setLdapPass] = useState('');
  const [ldapError, setLdapError] = useState('');
  const [ldapBusy, setLdapBusy] = useState(false);

  useEffect(() => {
    api
      .get<{ registration: boolean; domains: string[] }>('/auth/config')
      .then((r) => {
        setReg(r);
        if (r.domains.length) setDomain(r.domains[0]);
      })
      .catch(() => setReg(null));
    api
      .get<{ providers: { id: string; name: string; kind: 'oidc' | 'ldap' }[] }>('/auth/providers')
      .then((r) => setProviders(r.providers))
      .catch(() => setProviders([]));
  }, []);

  // OIDC 回调会带 ?sso=code 或 ?sso_error=... 回来，交换成会话后清掉查询串
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ssoError = params.get('sso_error');
    const ssoCode = params.get('sso');
    if (!ssoError && !ssoCode) return;
    window.history.replaceState(null, '', `${window.location.pathname}#/login`);
    if (ssoError) {
      setError(ssoError);
      return;
    }
    setBusy(true);
    api
      .post<{ token?: string; mfa?: boolean; challenge?: string }>('/auth/sso/exchange', { code: ssoCode })
      .then((r) => (r.mfa && r.challenge ? setChallenge(r.challenge) : login(r.token || '')))
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function ldapLogin(e: FormEvent) {
    e.preventDefault();
    if (!ldapProvider) return;
    setLdapError('');
    setLdapBusy(true);
    try {
      const r = await api.post<{ token?: string; mfa?: boolean; challenge?: string }>('/auth/ldap/login', { providerId: ldapProvider.id, username: ldapUser, password: ldapPass });
      // 开了两步验证：进入和密码登录相同的验证码步骤
      if (r.mfa && r.challenge) {
        setChallenge(r.challenge);
        setCode('');
        setLdapPass('');
        setLdapProvider(null);
        return;
      }
      await login(r.token || '');
    } catch (err) {
      setLdapError((err as Error).message);
    } finally {
      setLdapBusy(false);
    }
  }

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
    <div className="relative flex h-full items-center justify-center overflow-hidden bg-[#050810] p-6">
      {/* 深色安全邮箱背景：8K 母版在 docs/images/login-bg-8k.jpg，这里用 1x/2x 版本 */}
      <img
        src="/login-bg.jpg"
        srcSet="/login-bg.jpg 1x, /login-bg@2x.jpg 2x"
        alt=""
        aria-hidden="true"
        fetchPriority="high"
        decoding="async"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center md:w-[115%] md:max-w-none md:object-left"
      />
      <div className="pointer-events-none absolute inset-0 bg-[#03060c]/20" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#03060c]/5 via-transparent to-[#03060c]/30" />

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
        {!challenge && providers.length > 0 && (
          <div className="mt-5 border-t border-line pt-4">
            <p className="t-caption mb-2 text-center text-fg-3">或使用企业账号登录</p>
            <div className="space-y-2">
              {providers.map((p) =>
                p.kind === 'oidc' ? (
                  <a key={p.id} href={`/api/auth/oidc/${p.id}/start`} className="btn btn-secondary !h-9 w-full">
                    <Building2 size={14} /> {p.name}
                  </a>
                ) : (
                  <button key={p.id} type="button" className="btn btn-secondary !h-9 w-full" onClick={() => setLdapProvider(p)}>
                    <Building2 size={14} /> {p.name}
                  </button>
                ),
              )}
            </div>
          </div>
        )}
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

      <Modal
        open={!!ldapProvider}
        onClose={() => {
          setLdapProvider(null);
          setLdapUser('');
          setLdapPass('');
          setLdapError('');
        }}
        title={`使用 ${ldapProvider?.name || 'LDAP'} 登录`}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setLdapProvider(null)}>
              取消
            </button>
            <button className="btn btn-primary" form="ldap-login" type="submit" disabled={ldapBusy || !ldapUser || !ldapPass}>
              {ldapBusy ? <Spinner size={14} /> : '登录'}
            </button>
          </>
        }
      >
        <form id="ldap-login" onSubmit={ldapLogin}>
          <p className="t-footnote mb-3 text-fg-2">使用企业目录里的账号和密码登录；首次登录会按邮箱自动创建本地账号。</p>
          <Field label="企业账号">
            <input className="input !h-9" autoComplete="username" value={ldapUser} onChange={(e) => setLdapUser(e.target.value)} placeholder="用户名或企业邮箱" autoFocus />
          </Field>
          <Field label="密码">
            <input className="input !h-9" type="password" autoComplete="current-password" value={ldapPass} onChange={(e) => setLdapPass(e.target.value)} />
          </Field>
          {ldapError && <div className="t-footnote text-danger" role="alert">{ldapError}</div>}
        </form>
      </Modal>
    </div>
  );
}
