import { Monitor, Moon, Sun, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Field, Segmented, Spinner, Switch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { disableNotify, enableNotify, notifyEnabled, notifySupported } from '../../lib/notify';
import { useApp } from '../../lib/store';
import { useTheme } from '../../lib/theme';
import { setWallpaper, uploadWallpaper, useWallpaper, WALLPAPERS } from '../../lib/wallpaper';
import { Group, Row } from './shared';
import { InstallApp } from './InstallApp';

function WallpaperPicker() {
  const toast = useToast();
  const wp = useWallpaper();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [dim, setDim] = useState(wp.dim);
  useEffect(() => setDim(wp.dim), [wp.dim]);

  async function pick(id: string) {
    try {
      await setWallpaper({ id });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }
  async function upload(f: File | undefined) {
    if (!f) return;
    if (!f.type.startsWith('image/')) return toast('请选择图片文件', 'error');
    if (f.size > 8 * 1024 * 1024) return toast('图片不能超过 8MB', 'error');
    setUploading(true);
    try {
      await uploadWallpaper(f);
      toast('已设为背景壁纸', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  const tile = (active: boolean) =>
    `group relative aspect-[16/10] overflow-hidden rounded-xl border-2 transition ${active ? 'border-accent shadow-[0_0_0_3px_var(--accent-soft)]' : 'border-transparent hover:border-line-strong'}`;

  return (
    <Group title="背景壁纸" desc="为邮件界面选择背景，侧边栏、列表和邮件卡片会以毛玻璃效果透出壁纸。选择会同步到你的所有设备">
      <div className="grid grid-cols-3 gap-3 p-4 sm:grid-cols-4 lg:grid-cols-6">
        <button className={tile(wp.id === 'none')} onClick={() => pick('none')} title="无壁纸">
          <div className="flex h-full w-full items-center justify-center bg-surface-2 text-[12px] text-fg-2">无</div>
        </button>
        {WALLPAPERS.map((w) => (
          <button key={w.id} className={tile(wp.id === w.id)} onClick={() => pick(w.id)} title={w.name}>
            <div className="h-full w-full" style={{ background: w.css }} />
            <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 to-transparent px-2 pb-1 pt-3 text-left text-[11px] font-medium text-white">{w.name}</span>
          </button>
        ))}
        <button className={tile(wp.id === 'custom')} onClick={() => fileRef.current?.click()} title="上传本地图片" disabled={uploading}>
          {wp.id === 'custom' && wp.customUrl ? (
            <div className="h-full w-full" style={{ background: `url("${wp.customUrl}") center / cover` }} />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-surface-2 text-[12px] text-fg-2">
              {uploading ? <Spinner size={16} /> : <Upload size={16} />}
              本地上传
            </div>
          )}
          {wp.id === 'custom' && (
            <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 to-transparent px-2 pb-1 pt-3 text-left text-[11px] font-medium text-white">
              {uploading ? '上传中…' : '自定义 · 点击更换'}
            </span>
          )}
        </button>
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" className="hidden" onChange={(e) => upload(e.target.files?.[0])} />
      </div>
      {wp.id !== 'none' && (
        <Row label={`背景遮罩：${dim}%`} hint="壁纸颜色较艳或文字不够清晰时，调高遮罩（深色模式压暗，浅色模式提亮）">
          <input
            type="range"
            min={0}
            max={80}
            step={5}
            value={dim}
            onChange={(e) => setDim(Number(e.target.value))}
            onPointerUp={() => setWallpaper({ dim }).catch((e) => toast(e.message, 'error'))}
            onKeyUp={() => setWallpaper({ dim }).catch((e) => toast(e.message, 'error'))}
            className="w-40 accent-[var(--accent)]"
          />
        </Row>
      )}
    </Group>
  );
}

export function General() {
  const { user, mailboxes, refreshMe } = useApp();
  const { pref, setPref } = useTheme();
  const toast = useToast();
  const [name, setName] = useState(user?.name || '');
  const [defFrom, setDefFrom] = useState(user?.default_from || '');
  const [pw, setPw] = useState({ old: '', next: '', confirm: '' });
  const [darkAdapt, setDarkAdapt] = useState(() => localStorage.getItem('cm.darkAdapt') !== 'off');
  const [notify, setNotify] = useState(notifyEnabled);
  const [undoSend, setUndoSend] = useState(() => localStorage.getItem('cm.undoSend') ?? '10');
  const [composeMode, setComposeMode] = useState<'markdown' | 'plain'>(() => (localStorage.getItem('cm.composeMode') === 'plain' ? 'plain' : 'markdown'));

  async function saveProfile() {
    try {
      await api.patch('/auth/profile', { name, default_from: defFrom });
      await refreshMe();
      toast('已保存', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }
  async function changePw() {
    if (pw.next !== pw.confirm) return toast('两次输入的新密码不一致', 'error');
    try {
      await api.post('/auth/password', { oldPassword: pw.old, newPassword: pw.next });
      toast('密码已更新，请重新登录', 'success');
      setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <InstallApp />

      <Group title="外观" desc="遵循 Apple 设计规范的浅色 / 深色外观，可跟随系统自动切换">
        <Row first label="外观模式">
          <Segmented
            value={pref}
            onChange={setPref}
            options={[
              { value: 'light', label: <><Sun size={13} /> 浅色</> },
              { value: 'dark', label: <><Moon size={13} /> 深色</> },
              { value: 'system', label: <><Monitor size={13} /> 跟随系统</> },
            ]}
          />
        </Row>
        <Row label="深色模式下的 HTML 邮件" hint="默认智能适配深色阅读，可在阅读邮件时一键切换为原始配色">
          <Switch
            on={darkAdapt}
            onChange={(v) => {
              setDarkAdapt(v);
              localStorage.setItem('cm.darkAdapt', v ? 'on' : 'off');
              toast(v ? '已开启深色适配' : '已改为显示原始配色', 'success');
            }}
          />
        </Row>
        <Row label="默认正文模式" hint="Markdown：渲染为 HTML 发送；原样发送：纯文本，不做任何改动">
          <Segmented
            value={composeMode}
            onChange={(v) => {
              if (v === composeMode) return;
              setComposeMode(v);
              localStorage.setItem('cm.composeMode', v);
              toast('已更新默认正文模式', 'success');
            }}
            options={[
              { value: 'markdown', label: 'Markdown' },
              { value: 'plain', label: '原样发送' },
            ]}
          />
        </Row>
        <Row label="撤销发送" hint="点发送后等待几秒再真正发出，期间可以点「撤销」改回草稿">
          <Segmented
            value={undoSend}
            onChange={(v) => {
              setUndoSend(v);
              localStorage.setItem('cm.undoSend', v);
            }}
            options={[
              { value: '0', label: '关闭' },
              { value: '5', label: '5 秒' },
              { value: '10', label: '10 秒' },
              { value: '20', label: '20 秒' },
            ]}
          />
        </Row>
        {notifySupported() && (
          <Row label="新邮件通知" hint="页面在后台或已添加到主屏幕并打开时，收件箱有新邮件会弹出系统通知（iPhone 需先「添加到主屏幕」）">
            <Switch
              on={notify}
              onChange={async (v) => {
                if (!v) return disableNotify(), setNotify(false);
                if (await enableNotify()) return setNotify(true), toast('已开启新邮件通知', 'success');
                toast('浏览器未允许通知，请在浏览器的网站设置里允许', 'error');
              }}
            />
          </Row>
        )}
      </Group>

      <WallpaperPicker />

      <Group title="个人资料" action={<button className="btn btn-primary !h-7" onClick={saveProfile}>保存</button>}>
        <div className="p-4 pb-1">
          <Field label="登录邮箱">
            <input className="input" value={user?.email || ''} disabled />
          </Field>
          <Field label="显示名称">
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="默认发件地址">
            <select className="input" value={defFrom} onChange={(e) => setDefFrom(e.target.value)}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.address}>
                  {m.address}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Group>

      <Group title="修改密码" desc="修改后所有已登录设备需要重新登录">
        <div className="grid gap-x-3 p-4 pb-1 sm:grid-cols-3">
          <Field label="当前密码">
            <input className="input" type="password" autoComplete="current-password" value={pw.old} onChange={(e) => setPw({ ...pw, old: e.target.value })} />
          </Field>
          <Field label="新密码（至少 8 位）">
            <input className="input" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          </Field>
          <Field label="确认新密码">
            <input className="input" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
          </Field>
        </div>
        <div className="flex justify-end px-4 pb-4">
          <button className="btn btn-primary" onClick={changePw} disabled={!pw.old || pw.next.length < 8}>
            更新密码
          </button>
        </div>
      </Group>
    </>
  );
}
