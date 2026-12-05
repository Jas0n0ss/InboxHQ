-- 企业身份源：OIDC（Azure AD / Entra、Google、Keycloak 等）与 LDAP
CREATE TABLE IF NOT EXISTS identity_providers (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('oidc', 'ldap')),
  name       TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  config     TEXT NOT NULL,              -- JSON；密钥字段用 encryptSecret 加密
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 用户来源：NULL 表示本地账号，否则指向首次登录使用的身份源
ALTER TABLE users ADD COLUMN idp_id TEXT REFERENCES identity_providers(id) ON DELETE SET NULL;

-- OIDC 授权过程的一次性 state（含 PKCE verifier 与 nonce）
CREATE TABLE IF NOT EXISTS sso_states (
  id          TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  verifier    TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- 授权成功后换取会话的一次性 code
CREATE TABLE IF NOT EXISTS sso_codes (
  code       TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
