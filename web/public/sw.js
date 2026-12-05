// InboxHQ service worker：让网页可以「添加到主屏幕」安装，并在后台标签页显示新邮件通知。
// 不缓存任何接口数据：邮件内容只从服务器实时读取。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// 保留一个 fetch 监听器：部分浏览器把它作为「可安装」的必要条件。
// 不做任何缓存/改写，页面和 API 仍然全部走网络，避免装到旧版本。
self.addEventListener('fetch', () => {});

// 点击通知：切回已打开的窗口，没有就新开收件箱
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/#/mail/inbox';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) {
          c.navigate(url).catch(() => {});
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
