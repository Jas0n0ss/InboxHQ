import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { ensureSsoUser, type IdentityRow } from '../src/lib/identity';

const provider = { id: 'idp_1', kind: 'oidc' } as IdentityRow;
const config = { autoCreate: false } as never;

/** 只模拟 ensureSsoUser 用到的两条查询：域名是否启用、按邮箱找用户 */
function envWith(user: Record<string, unknown> | null): Env {
  return {
    MAIL_DOMAINS: 'msfts.org',
    DB: {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => (sql.includes('FROM domains') ? null : sql.includes('FROM users') ? user : null),
          run: async () => ({}),
        }),
      }),
    },
  } as unknown as Env;
}

const base = { id: 'u1', email: 'bob@msfts.org', name: 'Bob', is_active: 1, token_version: 0 };

describe('身份源登录与本地账号', () => {
  it('不会自动关联没绑定过的本地账号', async () => {
    await expect(ensureSsoUser(envWith({ ...base, role: 'member', idp_id: null }), provider, config, 'bob@msfts.org', 'Bob')).rejects.toThrow('已有本地账号');
  });
  it('绑定到别的身份源也不行', async () => {
    await expect(ensureSsoUser(envWith({ ...base, role: 'member', idp_id: 'idp_2' }), provider, config, 'bob@msfts.org', 'Bob')).rejects.toThrow('已有本地账号');
  });
  it('管理员账号一律不能走身份源', async () => {
    await expect(ensureSsoUser(envWith({ ...base, role: 'admin', idp_id: 'idp_1' }), provider, config, 'admin@msfts.org', 'x')).rejects.toThrow('管理员');
  });
  it('已绑定这个身份源的普通账号可以登录', async () => {
    const u = await ensureSsoUser(envWith({ ...base, role: 'member', idp_id: 'idp_1' }), provider, config, 'BOB@msfts.org', 'Bob');
    expect(u.id).toBe('u1');
  });
  it('不在邮件域名里的邮箱拒绝', async () => {
    await expect(ensureSsoUser(envWith(null), provider, config, 'x@evil.com', 'x')).rejects.toThrow('不在已启用的邮件域名');
  });
});
