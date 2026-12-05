/**
 * InboxHQ IMAP / SMTP 网关
 *
 * 环境变量：
 *   INBOXHQ_URL          Worker 地址（旧名 CLOUD_MAIL_URL 仍可用），例如 https://mail.msfts.org
 *   TLS_CERT / TLS_KEY   证书和私钥文件路径（PEM）。不设置则以明文端口运行，只用于本地开发
 *   IMAP_PORT            默认 993（无证书时 1143）
 *   SMTP_PORT            隐式 TLS 发信端口，默认 465（无证书时 1465）
 *   SUBMISSION_PORT      STARTTLS 发信端口，默认 587（无证书时不启用）
 *   HOSTNAME_PUBLIC      对外主机名，用于 SMTP 问候，例如 imap.msfts.org
 *   BIND_HOST            监听地址，默认有证书时 0.0.0.0、无证书时 127.0.0.1
 *
 * 证书文件不存在时会等待它出现（配合 compose 里的 certbot 容器首次申请证书），
 * 文件变化后自动重新加载，续期不用重启。
 */
import fs from 'node:fs';
import { startImap } from './imap/server.js';
import { startSmtp } from './smtp.js';

const certPath = process.env.TLS_CERT;
const keyPath = process.env.TLS_KEY;

if (certPath && keyPath) {
  let warned = false;
  while (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    if (!warned) console.log(`[gateway] waiting for certificate ${certPath} ...`);
    warned = true;
    await new Promise((r) => setTimeout(r, 5000));
  }
}
const tlsOptions = certPath && keyPath ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), minVersion: 'TLSv1.2' } : null;
// 没有证书时只监听本机，避免明文密码暴露在网络上
const host = process.env.BIND_HOST || (tlsOptions ? '0.0.0.0' : '127.0.0.1');
const name = process.env.HOSTNAME_PUBLIC || process.env.HOSTNAME || 'localhost';

if (!process.env.INBOXHQ_URL && !process.env.CLOUD_MAIL_URL) console.warn('[gateway] INBOXHQ_URL 未设置，默认 http://localhost:8787');

const servers = [];
servers.push(startImap({ port: Number(process.env.IMAP_PORT || (tlsOptions ? 993 : 1143)), tlsOptions, host }));
servers.push(startSmtp({ port: Number(process.env.SMTP_PORT || (tlsOptions ? 465 : 1465)), secure: !!tlsOptions, tlsOptions, name, host }));
if (tlsOptions) servers.push(startSmtp({ port: Number(process.env.SUBMISSION_PORT || 587), secure: false, tlsOptions, name, host }));

// 证书续期后重新加载：文件变化时自动触发，也可以手动发送 SIGHUP
function reloadCert() {
  if (!tlsOptions) return;
  try {
    const next = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
    for (const s of servers) {
      if (typeof s.updateSecureContext === 'function') s.updateSecureContext(next); // smtp-server（含 STARTTLS）
      else if (typeof s.setSecureContext === 'function') s.setSecureContext(next);
      else if (s.server && typeof s.server.setSecureContext === 'function') s.server.setSecureContext(next);
    }
    console.log('[gateway] TLS certificate reloaded');
  } catch (e) {
    console.error('[gateway] reload failed:', e.message);
  }
}
process.on('SIGHUP', reloadCert);
if (tlsOptions) {
  let timer;
  fs.watchFile(certPath, { interval: 60_000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    // 证书和私钥分两次写入，稍等再读
    clearTimeout(timer);
    timer = setTimeout(reloadCert, 5000);
  });
}

const shutdown = () => {
  for (const s of servers) s.close?.();
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
