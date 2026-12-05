#!/usr/bin/env node
/**
 * 初始化 / 重置管理员账号（系统无公开注册，这是离线创建首个账号的途径）
 *
 * 用法：
 *   node scripts/init-admin.mjs --local                     # 读取 .dev.vars 中的 ADMIN_EMAIL / ADMIN_PASSWORD
 *   node scripts/init-admin.mjs --remote --email a@b.com --password 'xxx'
 *   node scripts/init-admin.mjs --local --print             # 只打印 SQL，不执行
 *
 * 若账号已存在则重置其密码并确保为 admin 角色。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto as crypto } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function readDevVars() {
  const out = {};
  if (!existsSync('.dev.vars')) return out;
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const vars = { ...readDevVars(), ...process.env };
const email = (opt('email') || vars.ADMIN_EMAIL || 'admin@msfts.org').trim().toLowerCase();
const password = opt('password') || vars.ADMIN_PASSWORD;
const name = opt('name') || 'Administrator';
const dbName = opt('db') || 'cloud-mail-db';
const target = flag('remote') ? '--remote' : '--local';

if (!password) {
  console.error('缺少密码：请使用 --password 或在 .dev.vars / 环境变量中设置 ADMIN_PASSWORD');
  process.exit(1);
}
if (password.length < 8) {
  console.error('密码至少 8 位');
  process.exit(1);
}

const b64 = (u8) => Buffer.from(u8).toString('base64');
const rid = (p) => `${p}_${Buffer.from(crypto.getRandomValues(new Uint8Array(10))).toString('hex')}`;

async function hashPassword(pw) {
  const iterations = 100000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const hash = await hashPassword(password);
const ts = Date.now();
const domain = email.split('@')[1];
const userId = rid('usr');

const sql = `
INSERT OR IGNORE INTO domains (id, name, created_at) VALUES (${q(rid('dom'))}, ${q(domain)}, ${ts});
INSERT INTO users (id, email, name, password_hash, role, default_from, created_at, updated_at)
  VALUES (${q(userId)}, ${q(email)}, ${q(name)}, ${q(hash)}, 'admin', ${q(email)}, ${ts}, ${ts})
  ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash, role = 'admin', is_active = 1,
    token_version = users.token_version + 1, updated_at = excluded.updated_at;
INSERT OR IGNORE INTO mailboxes (id, address, domain_id, display_name, user_id, is_shared, created_at)
  SELECT ${q(rid('mbx'))}, ${q(email)}, d.id, 'InboxHQ', u.id, 0, ${ts}
  FROM domains d, users u WHERE d.name = ${q(domain)} AND u.email = ${q(email)};
UPDATE mailboxes SET user_id = (SELECT id FROM users WHERE email = ${q(email)}) WHERE address = ${q(email)} AND user_id IS NULL;
`;

if (flag('print')) {
  console.log(sql);
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'inboxhq-'));
const file = join(dir, 'init-admin.sql');
writeFileSync(file, sql);
console.log(`→ 在${target === '--remote' ? '远程' : '本地'} D1（${dbName}）中初始化管理员 ${email}`);
execFileSync('npx', ['wrangler', 'd1', 'execute', dbName, target, '--file', file, '-y'], { stdio: 'inherit' });
console.log(`✓ 完成。登录邮箱：${email}`);
