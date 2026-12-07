import { AtSign, Building2, Lock, Mail, ShieldCheck, User } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { Field, Modal, Spinner, useToast } from '../components/ui';

export default function Login() {
  const { login, appName } = useApp();
  const toast = useToast();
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
    <div className="login-stage flex items-center justify-center overflow-y-auto p-6">
      <div className="login-grid" aria-hidden="true" />
      <div className="login-horizon" aria-hidden="true" />

      <form onSubmit={submit} className="login-card anim-pop">
        <div className="login-icon-tile" aria-hidden="true">
          <svg width="34" height="34" viewBox="0 0 48 48" fill="none">
            <rect x="6.25" y="11.25" width="35.5" height="25.5" rx="4.25" stroke="currentColor" strokeWidth="1.45" />
            <path d="M8.4 14.1 24 25.1l15.6-11" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M8.6 34.1 19 24.7M39.4 34.1 29 24.7" stroke="currentColor" strokeWidth="1.05" strokeLinecap="round" opacity=".5" />
          </svg>
        </div>
        <h1 className="login-title">{mode === 'register' ? '创建邮箱账号' : appName}</h1>
        <p className="login-subtitle">
          {challenge ? '输入验证器中的 6 位验证码' : mode === 'login' ? '登录以管理邮件、域名与工作区' : '创建一个新的邮箱账号'}
        </p>

        {mode === 'login' ? (
          challenge ? (
            <>
              <div className="mb-4 mt-6 flex items-center gap-2.5 rounded-2xl border border-white/[0.06] bg-white/[0.035] px-3.5 py-3">
                <ShieldCheck size={16} className="flex-none text-[#9aa5b4]" />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[#e3e8ef]">两步验证</div>
                  <div className="truncate text-[11px] text-[#7d8797]">{email}</div>
                </div>
              </div>
              <label className="login-field mb-3">
                <ShieldCheck size={16} />
                <input
                  className={recovery ? 'font-mono tracking-[0.12em] uppercase' : 'tracking-[0.3em]'}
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
                <button type="button" className="login-link" onClick={() => (setRecovery((v) => !v), setCode(''))}>
                  {recovery ? '使用验证器验证码' : '使用恢复码'}
                </button>
                <button type="button" className="login-link" onClick={backToPassword}>
                  返回
                </button>
              </div>
            </>
          ) : (
            <div className="mt-7">
              <label className="login-field mb-3">
                <Mail size={17} />
                <input type="email" autoComplete="username" placeholder="邮箱" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
              </label>
              <label className="login-field">
                <Lock size={17} />
                <input type="password" autoComplete="current-password" placeholder="密码" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </label>
            </div>
          )
        ) : (
          <div className="mt-7">
            <label className="login-field mb-3">
              <User size={17} />
              <input autoComplete="name" placeholder="姓名（可选）" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </label>
            <div className="mb-3 flex items-center gap-2">
              <label className="login-field min-w-0 flex-1">
                <AtSign size={17} />
                <input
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
                <label className="login-field !w-auto shrink-0 px-3">
                  <select className="!w-auto" value={domain} onChange={(e) => setDomain(e.target.value)} aria-label="域名">
                    {reg.domains.map((d) => (
                      <option key={d} value={d}>
                        @{d}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="shrink-0 text-[13px] text-[#7d8797]">@{domain}</span>
              )}
            </div>
            <label className="login-field mb-3">
              <Lock size={17} />
              <input type="password" autoComplete="new-password" placeholder="密码（至少 8 位）" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required />
            </label>
            <label className="login-field">
              <Lock size={17} />
              <input type="password" autoComplete="new-password" placeholder="再次输入密码" minLength={8} value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
            </label>
          </div>
        )}

        {error && <div className="mt-4 text-center text-[12px] text-[#ff8d8d]" role="alert">{error}</div>}
        <button
          className="login-submit"
          aria-busy={busy}
          disabled={busy || (!!challenge && (recovery ? code.trim().length < 9 : code.length !== 6))}
        >
          {busy ? <Spinner size={16} className="!text-[#090b0f]" /> : challenge ? '验证并登录' : mode === 'login' ? '安全登录' : '注册并登录'}
        </button>

        {mode === 'login' && !challenge && (
          <div className="mt-4 text-center">
            <button type="button" className="login-link" onClick={() => toast('请联系管理员重置密码', 'info')}>
              忘记密码
            </button>
          </div>
        )}

        {!challenge && providers.length > 0 && (
          <div className="login-divider">
            <p className="mb-2 text-center text-[11px] text-[#626d7c]">或使用企业账号登录</p>
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
              {providers.map((p) =>
                p.kind === 'oidc' ? (
                  <a key={p.id} href={`/api/auth/oidc/${p.id}/start`} className="login-link inline-flex items-center gap-1.5">
                    <Building2 size={13} /> {p.name}
                  </a>
                ) : (
                  <button key={p.id} type="button" className="login-link inline-flex items-center gap-1.5" onClick={() => setLdapProvider(p)}>
                    <Building2 size={13} /> {p.name}
                  </button>
                ),
              )}
            </div>
          </div>
        )}

        {!challenge && (
          <p className="mt-5 text-center text-[11px] leading-5 text-[#626d7c]">
            {reg?.registration ? (
              <>
                {mode === 'login' ? '还没有账号？' : '已有账号？'}
                <button type="button" className="login-link ml-1" onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}>
                  {mode === 'login' ? '注册' : '登录'}
                </button>
              </>
            ) : (
              '账号由管理员统一创建，如需开通请联系管理员'
            )}
          </p>
        )}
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
