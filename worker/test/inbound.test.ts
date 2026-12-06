import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { handleEmail, resolveMailbox, UNKNOWN_RECIPIENT_REJECT } from '../src/lib/inbound';

function mockEnv(results: unknown[]): Env {
  const queue = [...results];
  const statement = {
    bind: () => statement,
    first: async () => queue.shift() ?? null,
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 0 } }),
  };
  return {
    DB: { prepare: () => statement },
    ADMIN_EMAIL: 'admin@msfts.org',
  } as unknown as Env;
}

describe('收件地址解析', () => {
  it('精确匹配邮箱', async () => {
    const env = mockEnv([{ id: 'mbx_user', address: 'user@msfts.org' }]);
    const mailbox = await resolveMailbox(env, 'user@msfts.org');
    expect(mailbox?.id).toBe('mbx_user');
  });

  it('别名投递到目标邮箱', async () => {
    const env = mockEnv([{ id: 'mbx_alias', address: 'hello@msfts.org', alias_of: 'mbx_user' }, { id: 'mbx_user', address: 'user@msfts.org' }]);
    const mailbox = await resolveMailbox(env, 'hello@msfts.org');
    expect(mailbox?.id).toBe('mbx_user');
  });

  it('未知收件人不会回退到管理员邮箱', async () => {
    const env = mockEnv([null, null]);
    const mailbox = await resolveMailbox(env, 'nobody@msfts.org');
    expect(mailbox).toBeNull();
  });

  it('显式 Catch-all 仍然是有效的兜底', async () => {
    const env = mockEnv([null, { catch_all_mailbox_id: 'mbx_catch' }, { id: 'mbx_catch', address: 'catch@msfts.org' }]);
    const mailbox = await resolveMailbox(env, 'nobody@msfts.org');
    expect(mailbox?.id).toBe('mbx_catch');
  });

  it('拒信原因使用标准的 5.1.1 User unknown', () => {
    expect(UNKNOWN_RECIPIENT_REJECT).toMatch(/^5\.1\.1/);
    expect(UNKNOWN_RECIPIENT_REJECT).toMatch(/User unknown/i);
  });

  it('handleEmail 对未知收件人调用 setReject，并且不读取正文', async () => {
    let rejected = '';
    let read = false;
    const env = mockEnv([null, null]);
    const message = {
      to: 'nobody@msfts.org',
      from: 'sender@example.com',
      get raw() {
        read = true;
        throw new Error('raw should not be read for an unknown recipient');
      },
      setReject: (reason: string) => {
        rejected = reason;
      },
    } as unknown as ForwardableEmailMessage;

    await handleEmail(message, env, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
    expect(read).toBe(false);
    expect(rejected).toContain('5.1.1');
    expect(rejected).toContain('nobody@msfts.org');
  });
});
