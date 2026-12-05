/**
 * 邮件客户端自动配置：用户在客户端里只输入邮箱地址，客户端自己找到 IMAP / SMTP 服务器。
 *
 *  - Thunderbird 等：GET /.well-known/autoconfig/mail/config-v1.1.xml、/mail/config-v1.1.xml
 *  - Outlook（POX Autodiscover）：POST /autodiscover/autodiscover.xml
 *  - iPhone / iPad / Mac：登录网页后下载 .mobileconfig 描述文件（/api/sync/mobileconfig）
 *
 * 网关主机名来自环境变量 MAIL_CLIENT_HOST，未设置表示网关尚未部署。
 */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { escapeHtml } from '../lib/util';

export const PORTS = { imap: 993, smtp: 465, submission: 587 };

export function clientHost(env: Env): string | null {
  return (env.MAIL_CLIENT_HOST || '').trim() || null;
}

const autoconfig = new Hono<AppEnv>();

function thunderbird(env: Env, email: string): string {
  const host = clientHost(env)!;
  const domain = email.split('@')[1] || (env.MAIL_DOMAINS || '').split(',')[0] || host;
  const name = escapeHtml(env.APP_NAME || 'InboxHQ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${escapeHtml(domain)}">
    <domain>${escapeHtml(domain)}</domain>
    <displayName>${name}</displayName>
    <displayShortName>${name}</displayShortName>
    <incomingServer type="imap">
      <hostname>${escapeHtml(host)}</hostname>
      <port>${PORTS.imap}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${escapeHtml(host)}</hostname>
      <port>${PORTS.smtp}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;
}

const xml = (body: string) => new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });

autoconfig.get('/.well-known/autoconfig/mail/config-v1.1.xml', (c) => {
  if (!clientHost(c.env)) return c.notFound();
  return xml(thunderbird(c.env, c.req.query('emailaddress') || ''));
});
autoconfig.get('/mail/config-v1.1.xml', (c) => {
  if (!clientHost(c.env)) return c.notFound();
  return xml(thunderbird(c.env, c.req.query('emailaddress') || ''));
});

/** Outlook 经典 Autodiscover（POX）：请求体里带 <EMailAddress> */
async function autodiscover(c: { env: Env; req: { method: string; text: () => Promise<string> } }) {
  const host = clientHost(c.env);
  if (!host) return new Response('Not found', { status: 404 });
  let email = '';
  if (c.req.method === 'POST') {
    const body = await c.req.text();
    email = body.match(/<EMailAddress>([^<]+)<\/EMailAddress>/i)?.[1]?.trim() || '';
  }
  const proto = (type: string, port: number) => `
      <Protocol>
        <Type>${type}</Type>
        <Server>${escapeHtml(host)}</Server>
        <Port>${port}</Port>
        <LoginName>${escapeHtml(email)}</LoginName>
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>`;
  return xml(`<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>${proto('IMAP', PORTS.imap)}${proto('SMTP', PORTS.smtp)}
    </Account>
  </Response>
</Autodiscover>`);
}

for (const path of ['/autodiscover/autodiscover.xml', '/Autodiscover/Autodiscover.xml']) {
  autoconfig.on(['GET', 'POST'], path, (c) => autodiscover({ env: c.env, req: { method: c.req.method, text: () => c.req.text() } }));
}

/** Apple 配置描述文件：包含服务器和账号，不包含密码（安装时由系统提示输入） */
export function mobileconfig(env: Env, email: string, name: string): string {
  const host = escapeHtml(clientHost(env)!);
  const app = escapeHtml(env.APP_NAME || 'InboxHQ');
  const e = escapeHtml(email);
  const uuid = () => crypto.randomUUID().toUpperCase();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>EmailAccountDescription</key><string>${app} (${e})</string>
      <key>EmailAccountName</key><string>${escapeHtml(name || email)}</string>
      <key>EmailAccountType</key><string>EmailTypeIMAP</string>
      <key>EmailAddress</key><string>${e}</string>
      <key>IncomingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>IncomingMailServerHostName</key><string>${host}</string>
      <key>IncomingMailServerPortNumber</key><integer>${PORTS.imap}</integer>
      <key>IncomingMailServerUseSSL</key><true/>
      <key>IncomingMailServerUsername</key><string>${e}</string>
      <key>OutgoingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>OutgoingMailServerHostName</key><string>${host}</string>
      <key>OutgoingMailServerPortNumber</key><integer>${PORTS.smtp}</integer>
      <key>OutgoingMailServerUseSSL</key><true/>
      <key>OutgoingMailServerUsername</key><string>${e}</string>
      <key>OutgoingPasswordSameAsIncomingPassword</key><true/>
      <key>PayloadDisplayName</key><string>${app}</string>
      <key>PayloadIdentifier</key><string>org.inboxhq.account.${uuid()}</string>
      <key>PayloadType</key><string>com.apple.mail.managed</string>
      <key>PayloadUUID</key><string>${uuid()}</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDisplayName</key><string>${app} 邮箱</string>
  <key>PayloadIdentifier</key><string>org.inboxhq.profile.${uuid()}</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${uuid()}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>`;
}

export default autoconfig;
