-- 两步验证（TOTP）
-- secret 用 ENCRYPTION_KEY 加密存储；recovery_codes 存 SHA-256 哈希数组的 JSON。
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret         TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 0,
  last_used_step INTEGER NOT NULL DEFAULT 0,
  recovery_codes TEXT NOT NULL DEFAULT '[]',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
