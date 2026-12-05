import { CheckCircle2, Download, MonitorSmartphone, Share } from 'lucide-react';
import { useToast } from '../../components/ui';
import { usePwaInstall } from '../../lib/pwa';
import { Group, Row } from './shared';

/**
 * 设置 → 通用里的 PWA 安装入口。
 * Chromium 走 beforeinstallprompt；iOS 没有安装事件，只能提示「分享 → 添加到主屏幕」。
 */
export function InstallApp() {
  const toast = useToast();
  const { canInstall, installed, isIos, install } = usePwaInstall();

  async function handleInstall() {
    const outcome = await install();
    if (outcome === 'accepted') toast('已开始安装 InboxHQ', 'success');
    else if (outcome === 'dismissed') toast('已取消安装，可随时再试', 'info');
    else toast('当前浏览器没有提供安装按钮，请按下面的说明操作', 'info');
  }

  return (
    <Group title="安装到桌面" desc="把 InboxHQ 装成独立应用：有自己的窗口和图标，收件箱有新邮件时可以弹出系统通知">
      <Row
        first
        label={installed ? '已安装' : '安装 InboxHQ'}
        hint={
          installed
            ? '当前正以应用模式运行，关掉浏览器标签页也不会退出。'
            : canInstall
              ? '点击安装，之后从桌面或启动台打开。'
              : isIos
                ? 'iPhone / iPad 需要在 Safari 里手动添加。'
                : '当前浏览器没有弹出安装提示，可以用地址栏的安装图标或浏览器菜单安装。'
        }
      >
        {installed ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--success-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--success)]">
            <CheckCircle2 size={13} /> 正在以应用模式运行
          </span>
        ) : canInstall ? (
          <button className="btn btn-primary !h-8" onClick={handleInstall}>
            <Download size={13} /> 安装
          </button>
        ) : (
          <MonitorSmartphone size={18} className="text-fg-3" />
        )}
      </Row>

      {!installed && (
        <>
          {isIos ? (
            <Row label="iPhone / iPad" hint="Safari 底部或顶部的分享按钮 → 添加到主屏幕 → 添加">
              <Share size={16} className="text-fg-3" />
            </Row>
          ) : (
            <Row label="Chrome / Edge" hint="地址栏右侧的安装图标，或菜单 → 安装 InboxHQ / 安装此站点为应用">
              <Download size={16} className="text-fg-3" />
            </Row>
          )}
          <Row label="安装后" hint="独立窗口打开；页面在后台时新邮件会通过系统通知提醒（需允许通知权限）">
            <span className="t-caption text-fg-3">PWA</span>
          </Row>
        </>
      )}
    </Group>
  );
}
