import { Copy, Download, ShieldCheck } from 'lucide-react';
import { useMemo, useState } from 'react';
import { renderSVG } from 'uqr';
import { Field, Modal, Spinner, useAsync, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { Group, Row } from './shared';

interface MfaStatus {
  enabled: boolean;
  pending: boolean;
  recoveryCodesLeft: number;
}

interface SetupPayload {
  secret: string;
  otpauth: string;
  issuer: string;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const toast = useToast();
  const text = codes.join('\n');

  function download() {
    const blob = new Blob([`InboxHQ 恢复码\n\n${text}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'inboxhq-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Modal
      open
      onClose={onDone}
      title="恢复码"
      footer={
        <button className="btn btn-primary" onClick={onDone}>
          我已保存
        </button>
      }
    >
      <p className="t-footnote mb-3 text-fg-2">每串只能使用一次。关闭后不再显示，请存进密码管理器或打印出来。</p>
      <div className="grid grid-cols-2 gap-2 rounded-xl bg-surface-2 p-3 font-mono text-[13px]">
        {codes.map((code) => (
          <span key={code}>{code}</span>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <button
          className="btn btn-secondary !h-8"
          onClick={() => {
            navigator.clipboard.writeText(text);
            toast('已复制全部恢复码', 'success');
          }}
        >
          <Copy size={13} /> 复制
        </button>
        <button className="btn btn-secondary !h-8" onClick={download}>
          <Download size={13} /> 下载
        </button>
      </div>
    </Modal>
  );
}

export function MfaSettings() {
  const toast = useToast();
  const { logout } = useApp();
  const { data, loading, error, reload } = useAsync(() => api.get<MfaStatus>('/auth/mfa'), []);
  const [setup, setSetup] = useState<SetupPayload | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [regenOpen, setRegenOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [manageCode, setManageCode] = useState('');
  const [busy, setBusy] = useState<'' | 'setup' | 'enable' | 'disable' | 'regen'>('');

  const qr = useMemo(
    () =>
      setup
        ? renderSVG(setup.otpauth, { ecc: 'M', border: 2, pixelSize: 8, whiteColor: '#ffffff', blackColor: '#111111' })
        : '',
    [setup],
  );

  async function startSetup() {
    setBusy('setup');
    try {
      const r = await api.post<SetupPayload>('/auth/mfa/setup');
      setSetup(r);
      setSetupCode('');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function enable() {
    setBusy('enable');
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/auth/mfa/enable', { code: setupCode });
      setSetup(null);
      setSetupCode('');
      setCodes(r.recoveryCodes);
      reload();
      toast('两步验证已开启', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function disable() {
    setBusy('disable');
    try {
      await api.post('/auth/mfa/disable', { password, code: manageCode.trim() });
      setDisableOpen(false);
      setPassword('');
      setManageCode('');
      toast('已关闭两步验证，请重新登录', 'success');
      logout();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function regenerate() {
    setBusy('regen');
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/auth/mfa/recovery-codes', { password, code: manageCode.trim() });
      setRegenOpen(false);
      setPassword('');
      setManageCode('');
      setCodes(r.recoveryCodes);
      reload();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  if (error && !data) {
    return (
      <Group title="两步验证" desc="读取状态失败，可能是网络问题或登录已过期。">
        <Row first label={error} hint="重试会重新请求 /auth/mfa">
          <button className="btn btn-secondary !h-8" onClick={reload}>
            重试
          </button>
        </Row>
      </Group>
    );
  }

  if (loading || !data) {
    return (
      <div className="flex justify-center p-10">
        <Spinner />
      </div>
    );
  }

  return (
    <>
      <Group
        title="两步验证"
        desc="登录时在密码之后再输入一次验证器 App 生成的 6 位验证码。支持 Google Authenticator、1Password、Microsoft Authenticator 等 TOTP 应用，PWA 里登录同样可用。"
      >
        <Row
          first
          label="状态"
          hint={data.enabled ? `已开启，剩余 ${data.recoveryCodesLeft} 个恢复码` : data.pending ? '已生成密钥，等待验证后生效' : '未开启：只凭密码即可登录'}
        >
          <span className={`badge ${data.enabled ? '!text-success' : '!text-fg-2'}`}>{data.enabled ? '已开启' : '未开启'}</span>
        </Row>
        <Row
          label={data.enabled ? '关闭两步验证' : '开启两步验证'}
          hint={data.enabled ? '关闭后所有已登录设备会退出，需要重新登录' : '会显示二维码与 10 个一次性恢复码'}
        >
          <button
            className={`btn ${data.enabled ? 'btn-danger' : 'btn-primary'} !h-8`}
            disabled={!!busy || !!setup}
            onClick={() => (data.enabled ? setDisableOpen(true) : startSetup())}
          >
            {busy === 'setup' ? <Spinner size={14} /> : data.enabled ? '关闭' : '开启'}
          </button>
        </Row>
        {data.enabled && (
          <Row label="恢复码" hint="验证器丢失时用来登录或关闭两步验证，每串只能使用一次">
            <button className="btn btn-secondary !h-8" disabled={!!busy} onClick={() => setRegenOpen(true)}>
              重新生成
            </button>
          </Row>
        )}
      </Group>

      {setup && (
        <Group title="绑定验证器" desc={`用验证器扫描二维码，或手动输入密钥。签发方：${setup.issuer}`}>
          <div className="flex flex-col gap-4 p-4 sm:flex-row">
            <div className="mx-auto h-40 w-40 flex-none rounded-xl bg-white p-2 [&_svg]:h-full [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: qr }} />
            <div className="min-w-0 flex-1">
              <div className="t-footnote mb-1 text-fg-2">手动密钥</div>
              <div className="mb-3 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[12.5px]">{setup.secret}</code>
                <button
                  className="icon-btn !h-7 !w-7"
                  aria-label="复制密钥"
                  onClick={() => {
                    navigator.clipboard.writeText(setup.secret);
                    toast('已复制密钥', 'success');
                  }}
                >
                  <Copy size={13} />
                </button>
              </div>
              <Field label="输入验证器当前显示的 6 位验证码">
                <input
                  className="input !h-9 tracking-[0.25em]"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={setupCode}
                  onChange={(e) => setSetupCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  aria-label="验证码"
                />
              </Field>
              <div className="flex gap-2">
                <button className="btn btn-primary !h-8" disabled={setupCode.length !== 6 || busy === 'enable'} onClick={enable}>
                  {busy === 'enable' ? <Spinner size={14} /> : '启用'}
                </button>
                <button
                  className="btn btn-secondary !h-8"
                  onClick={() => {
                    setSetup(null);
                    setSetupCode('');
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </Group>
      )}

      <Group title="登录保护" desc="开启两步验证后，密码登录会停在验证码这一步；已登录的会话不受影响。">
        <Row first label="PWA 与验证器" hint="添加到主屏幕后，验证码输入框支持系统自动填充与一次性验证码提示。">
          <ShieldCheck size={16} className="text-success" />
        </Row>
        <Row label="恢复码" hint="建议与密码分开保存；全部用完前重新生成，避免只剩最后一串。">
          <span className="t-footnote text-fg-2">{data.enabled ? `${data.recoveryCodesLeft} 个可用` : '开启后生成'}</span>
        </Row>
      </Group>

      {codes && <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />}

      <Modal
        open={disableOpen}
        onClose={() => {
          setDisableOpen(false);
          setPassword('');
          setManageCode('');
        }}
        title="关闭两步验证"
        footer={
          <>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setDisableOpen(false);
                setPassword('');
                setManageCode('');
              }}
            >
              取消
            </button>
            <button className="btn btn-danger" disabled={!password || !manageCode.trim() || busy === 'disable'} onClick={disable}>
              {busy === 'disable' ? <Spinner size={14} /> : '关闭并退出登录'}
            </button>
          </>
        }
      >
        <p className="t-footnote mb-3 text-fg-2">需要确认密码和当前验证码（或一个恢复码）。关闭后所有设备都需要重新登录。</p>
        <Field label="当前密码">
          <input className="input !h-9" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="验证码或恢复码">
          <input
            className="input !h-9"
            autoComplete="one-time-code"
            value={manageCode}
            onChange={(e) => setManageCode(e.target.value.toUpperCase())}
            placeholder="6 位验证码 / xxxxx-xxxxx"
          />
        </Field>
      </Modal>

      <Modal
        open={regenOpen}
        onClose={() => {
          setRegenOpen(false);
          setPassword('');
          setManageCode('');
        }}
        title="重新生成恢复码"
        footer={
          <>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setRegenOpen(false);
                setPassword('');
                setManageCode('');
              }}
            >
              取消
            </button>
            <button className="btn btn-primary" disabled={!password || !manageCode.trim() || busy === 'regen'} onClick={regenerate}>
              {busy === 'regen' ? <Spinner size={14} /> : '生成'}
            </button>
          </>
        }
      >
        <p className="t-footnote mb-3 text-fg-2">旧恢复码会立即失效。需要密码和验证器当前的 6 位验证码。</p>
        <Field label="当前密码">
          <input className="input !h-9" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="6 位验证码">
          <input
            className="input !h-9"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={manageCode}
            onChange={(e) => setManageCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
        </Field>
      </Modal>
    </>
  );
}

/** 绑定企业身份源：本地账号要先在这里输密码绑定，之后才能用 SSO / LDAP 登录 */
export function SsoLink() {
  const toast = useToast();
  const { user } = useApp();
  const link = useAsync(() => api.get<{ providerId: string | null; providerName: string | null }>('/auth/sso/link'), []);
  const providers = useAsync(() => api.get<{ providers: { id: string; name: string; kind: string }[] }>('/auth/providers'), []);
  const [providerId, setProviderId] = useState('');
  const [password, setPassword] = useState('');
  const list = providers.data?.providers || [];
  if (!list.length || user?.role === 'admin') return null;

  async function save(target: string | null) {
    try {
      await api.post('/auth/sso/link', { providerId: target, password });
      setPassword('');
      link.reload();
      toast(target ? '已绑定，之后可以用这个身份源登录' : '已解除绑定', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  const bound = link.data?.providerId;
  return (
    <Group title="企业身份源" desc="绑定后可以用公司账号（OIDC / LDAP）登录这个邮箱。为了确认是你本人，需要输入当前的登录密码。">
      <Row first label={bound ? `已绑定：${link.data?.providerName || bound}` : '未绑定'} hint={bound ? '解除后只能用邮箱和密码登录' : undefined}>
        {!bound && (
          <select className="input !h-8 !w-auto" value={providerId} onChange={(e) => setProviderId(e.target.value)} aria-label="选择身份源">
            <option value="">选择身份源</option>
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
      </Row>
      <div className="hairline-t flex flex-wrap items-center gap-2 px-4 py-3">
        <input type="password" className="input !h-8 min-w-[12rem] flex-1" placeholder="当前登录密码" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {bound ? (
          <button className="btn btn-secondary !h-8" disabled={!password} onClick={() => save(null)}>
            解除绑定
          </button>
        ) : (
          <button className="btn btn-primary !h-8" disabled={!password || !providerId} onClick={() => save(providerId)}>
            绑定
          </button>
        )}
      </div>
    </Group>
  );
}
