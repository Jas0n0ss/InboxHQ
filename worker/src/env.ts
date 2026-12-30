export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;

  APP_NAME?: string;
  MAIL_DOMAINS?: string;
  DEFAULT_FROM_NAME?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;

  JWT_SECRET?: string;
  ENCRYPTION_KEY?: string;
  JWT_EXPIRES_HOURS?: string;

  SEND_PROVIDER?: string;
  RESEND_API_KEY?: string;
  /** 可选：Resend API 地址，默认 https://api.resend.com */
  RESEND_API_URL?: string;
  ARCHIVE_SENT_TO_R2?: string;

  AI_PROVIDER?: string;
  AI_BASE_URL?: string;
  AI_API_KEY?: string;
  AI_MODEL?: string;
  AI_AUTO_CLASSIFY?: string;

  /** IMAP / SMTP 网关的主机名（例如 imap.msfts.org），为空表示未部署 */
  MAIL_CLIENT_HOST?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  default_from: string | null;
  via: 'jwt' | 'api_key';
  /** API Key 的权限范围：mail = 邮件客户端密码，只能收信和发信 */
  scope?: 'full' | 'mail';
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: AuthUser };
};

export interface Address {
  name: string;
  address: string;
}
