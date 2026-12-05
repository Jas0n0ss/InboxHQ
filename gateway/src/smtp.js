/**
 * SMTP 提交服务（客户端发信）：465 隐式 TLS、587 STARTTLS。
 * 只接受已登录用户的邮件，交给 Worker 的 /api/sync/send，由 Resend 投递并写入「已发送」。
 * 不做中继：未登录连接一律拒绝。
 */
import { SMTPServer } from 'smtp-server';
import { authenticate } from './api.js';

const MAX_SIZE = 40 * 1024 * 1024;

export function startSmtp({ port, secure, tlsOptions, host = '0.0.0.0', name }) {
  const server = new SMTPServer({
    name,
    secure,
    ...(tlsOptions || {}),
    disabledCommands: tlsOptions ? [] : ['STARTTLS'],
    // 未加密时不允许登录（本地开发可用 ALLOW_INSECURE_AUTH=true）
    allowInsecureAuth: process.env.ALLOW_INSECURE_AUTH === 'true',
    authMethods: ['PLAIN', 'LOGIN'],
    authOptional: false,
    size: MAX_SIZE,
    banner: 'InboxHQ submission',
    logger: false,

    async onAuth(auth, session, cb) {
      try {
        const r = await authenticate(auth.username, auth.password, session.remoteAddress);
        if (!r) return cb(new Error('Invalid credentials: use your email address and a InboxHQ API key'));
        cb(null, { user: r });
      } catch (e) {
        cb(e);
      }
    },

    onMailFrom(address, session, cb) {
      if (!session.user) return cb(Object.assign(new Error('Authentication required'), { responseCode: 530 }));
      cb();
    },

    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', async () => {
        if (stream.sizeExceeded) return cb(Object.assign(new Error('Message too large'), { responseCode: 552 }));
        try {
          const { api } = session.user;
          await api.send(
            Buffer.concat(chunks),
            session.envelope.mailFrom ? session.envelope.mailFrom.address : null,
            session.envelope.rcptTo.map((r) => r.address),
          );
          cb(null, 'Message queued');
        } catch (e) {
          console.error('[smtp] send failed:', e.message);
          const code = e.status && e.status < 500 ? 550 : 451;
          cb(Object.assign(new Error(e.message || 'Send failed'), { responseCode: code }));
        }
      });
    },
  });
  server.on('error', (e) => console.error('[smtp]', e.message));
  server.listen(port, host, () => console.log(`[smtp] listening on ${host}:${port}${secure ? ' (TLS)' : tlsOptions ? ' (STARTTLS)' : ' (plain, dev only)'}`));
  return server;
}
