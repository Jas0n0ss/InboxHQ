-- ============================================================
-- InboxHQ · D1 (SQLite) 初始化 Schema
-- 应用：wrangler d1 migrations apply cloud-mail-db --local|--remote
-- 说明：系统不提供公开注册，账号由初始化脚本或管理员在后台创建
-- ============================================================

PRAGMA foreign_keys = ON;

-- ---------- 用户 ----------
CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name            TEXT NOT NULL DEFAULT '',
  password_hash   TEXT NOT NULL,                 -- pbkdf2$<iter>$<salt_b64>$<hash_b64>
  role            TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  default_from    TEXT,                          -- 默认发件邮箱地址
  is_active       INTEGER NOT NULL DEFAULT 1,
  token_version   INTEGER NOT NULL DEFAULT 0,    -- 修改密码 / 禁用时递增，使旧 JWT 失效
  last_login_at   INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ---------- 域名 ----------
CREATE TABLE IF NOT EXISTS domains (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_active       INTEGER NOT NULL DEFAULT 1,
  dns_mx_ok       INTEGER NOT NULL DEFAULT 0,
  dns_spf_ok      INTEGER NOT NULL DEFAULT 0,
  dns_dkim_ok     INTEGER NOT NULL DEFAULT 0,
  dns_dmarc_ok    INTEGER NOT NULL DEFAULT 0,
  dns_checked_at  INTEGER,
  dns_detail      TEXT,                          -- JSON：最近一次 DNS 检测结果
  signature_html  TEXT NOT NULL DEFAULT '',      -- 域名默认签名
  catch_all_mailbox_id TEXT,                     -- 未匹配地址投递到的邮箱
  created_at      INTEGER NOT NULL
);

-- ---------- 邮箱 / 别名 ----------
CREATE TABLE IF NOT EXISTS mailboxes (
  id              TEXT PRIMARY KEY,
  address         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  domain_id       TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  display_name    TEXT NOT NULL DEFAULT '',
  user_id         TEXT REFERENCES users(id) ON DELETE SET NULL,   -- 归属用户
  is_shared       INTEGER NOT NULL DEFAULT 0,                     -- 1 = 团队共享，所有成员可见
  alias_of        TEXT REFERENCES mailboxes(id) ON DELETE CASCADE,-- 非空表示别名，投递到目标邮箱
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mailboxes_user ON mailboxes(user_id);
CREATE INDEX IF NOT EXISTS idx_mailboxes_domain ON mailboxes(domain_id);

-- ---------- 线程 ----------
CREATE TABLE IF NOT EXISTS threads (
  id                 TEXT PRIMARY KEY,
  mailbox_id         TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  subject            TEXT NOT NULL DEFAULT '',
  normalized_subject TEXT NOT NULL DEFAULT '',
  snippet            TEXT NOT NULL DEFAULT '',     -- 最新一封邮件的纯文本摘要
  participants       TEXT NOT NULL DEFAULT '[]',   -- JSON [{name,address}]
  message_count      INTEGER NOT NULL DEFAULT 0,
  unread_count       INTEGER NOT NULL DEFAULT 0,
  is_starred         INTEGER NOT NULL DEFAULT 0,
  is_archived        INTEGER NOT NULL DEFAULT 0,
  is_trashed         INTEGER NOT NULL DEFAULT 0,
  has_inbound        INTEGER NOT NULL DEFAULT 0,
  has_outbound       INTEGER NOT NULL DEFAULT 0,
  has_attachments    INTEGER NOT NULL DEFAULT 0,
  labels             TEXT NOT NULL DEFAULT '[]',   -- JSON ["工作","账单"]
  ai_category        TEXT,                         -- AI 分类：work/personal/finance/notification/promotion/spam ...
  ai_priority        TEXT,                         -- high / normal / low
  ai_is_spam         INTEGER NOT NULL DEFAULT 0,
  ai_summary         TEXT,                         -- AI 生成的线程摘要
  ai_todos           TEXT,                         -- JSON ["...","..."]
  ai_updated_at      INTEGER,
  last_message_at    INTEGER NOT NULL,
  created_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_mailbox_time ON threads(mailbox_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_flags ON threads(is_trashed, is_archived, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_subject ON threads(mailbox_id, normalized_subject);

-- ---------- 邮件 ----------
CREATE TABLE IF NOT EXISTS messages (
  id                 TEXT PRIMARY KEY,
  thread_id          TEXT REFERENCES threads(id) ON DELETE CASCADE,  -- 草稿可为空
  mailbox_id         TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  user_id            TEXT REFERENCES users(id) ON DELETE SET NULL,   -- 发件 / 草稿所属用户
  message_id_header  TEXT,                         -- RFC 5322 Message-ID（不含尖括号）
  in_reply_to        TEXT,
  references_header  TEXT,
  direction          TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status             TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'sent', 'draft', 'failed')),
  from_address       TEXT NOT NULL DEFAULT '',
  from_name          TEXT NOT NULL DEFAULT '',
  to_addrs           TEXT NOT NULL DEFAULT '[]',   -- JSON [{name,address}]
  cc_addrs           TEXT NOT NULL DEFAULT '[]',
  bcc_addrs          TEXT NOT NULL DEFAULT '[]',
  reply_to           TEXT,
  subject            TEXT NOT NULL DEFAULT '',
  text_preview       TEXT NOT NULL DEFAULT '',     -- 纯文本预览（前 280 字）
  body_text          TEXT,
  body_html          TEXT,
  body_r2_key        TEXT,                         -- 超大正文转存 R2
  body_mode          TEXT NOT NULL DEFAULT 'plain' CHECK (body_mode IN ('markdown', 'plain', 'html')),
  body_source        TEXT,                         -- 写信时的原始输入（Markdown 源 / 原样文本）
  raw_r2_key         TEXT,                         -- emails/{year}/{month}/{message_id}.eml
  size               INTEGER NOT NULL DEFAULT 0,
  is_read            INTEGER NOT NULL DEFAULT 0,
  has_attachments    INTEGER NOT NULL DEFAULT 0,
  provider_id        TEXT,                         -- 发信服务商返回的 ID
  error              TEXT,
  draft_meta         TEXT,                         -- 草稿附件等 JSON
  sent_at            INTEGER,
  received_at        INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages(message_id_header);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(user_id, status, updated_at DESC);

-- ---------- 附件 ----------
CREATE TABLE IF NOT EXISTS attachments (
  id            TEXT PRIMARY KEY,
  message_id    TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename      TEXT NOT NULL,
  mime_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
  size          INTEGER NOT NULL DEFAULT 0,
  r2_key        TEXT NOT NULL,                     -- attachments/{message_id}/{filename}
  content_id    TEXT,
  is_inline     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

-- ---------- 通讯录 ----------
CREATE TABLE IF NOT EXISTS contacts (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL DEFAULT '',
  email               TEXT NOT NULL COLLATE NOCASE,
  company             TEXT NOT NULL DEFAULT '',
  notes               TEXT NOT NULL DEFAULT '',
  tags                TEXT NOT NULL DEFAULT '[]',
  interaction_count   INTEGER NOT NULL DEFAULT 0,  -- 交互频率
  last_interaction_at INTEGER,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, email)
);
CREATE INDEX IF NOT EXISTS idx_contacts_user ON contacts(user_id, interaction_count DESC);

-- ---------- 签名 ----------
CREATE TABLE IF NOT EXISTS signatures (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  html        TEXT NOT NULL DEFAULT '',
  mailbox_id  TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,  -- 关联发件邮箱，为空表示通用
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signatures_user ON signatures(user_id);

-- ---------- AI 配置 ----------
CREATE TABLE IF NOT EXISTS ai_configs (
  id             TEXT PRIMARY KEY,
  user_id        TEXT REFERENCES users(id) ON DELETE CASCADE,  -- 为空表示全局（管理员配置）
  name           TEXT NOT NULL,
  provider       TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini', 'deepseek', 'openai_compatible')),
  base_url       TEXT NOT NULL DEFAULT '',
  api_key_enc    TEXT NOT NULL DEFAULT '',     -- AES-GCM 加密后的 Key
  api_key_hint   TEXT NOT NULL DEFAULT '',     -- 脱敏展示：sk-****abcd
  model          TEXT NOT NULL,
  system_prompt  TEXT NOT NULL DEFAULT '',
  temperature    REAL NOT NULL DEFAULT 0.4,
  is_enabled     INTEGER NOT NULL DEFAULT 1,
  is_default     INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_configs_user ON ai_configs(user_id);

-- ---------- API Key（外部调用） ----------
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  key_prefix    TEXT NOT NULL,                  -- cm_xxxxxx（用于展示）
  key_hash      TEXT NOT NULL UNIQUE,           -- SHA-256(key)
  last_used_at  INTEGER,
  expires_at    INTEGER,
  revoked_at    INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

-- ---------- 系统设置（键值） ----------
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- 明确关闭公开注册（后端同时硬编码返回 403）
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('registration_enabled', 'false', 0);
