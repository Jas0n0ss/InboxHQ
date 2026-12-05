import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { renderAIFailoverEmail, withAIFallback } from '../src/lib/ai';

function row(id: string, name: string) {
  return {
    id,
    name,
    provider: 'openai',
    base_url: 'https://example.com/v1',
    api_key_enc: '',
    model: 'test-model',
    system_prompt: '',
    temperature: 0.4,
    is_enabled: 1,
    user_id: null,
  };
}

function mockEnv(rows: ReturnType<typeof row>[]): Env {
  return {
    DB: {
      prepare: () => {
        const statement = {
          bind: () => statement,
          all: async () => ({ results: rows }),
          first: async () => null,
          run: async () => ({ meta: { changes: 1 } }),
        };
        return statement;
      },
    },
    JWT_SECRET: 'x'.repeat(40),
  } as unknown as Env;
}

const regionError = new Error('AI 请求失败（Google Gemini · 400）：User location is not supported for the API use.');

describe('AI 渠道 HA', () => {
  it('地区受限时自动切到下一个渠道', async () => {
    const env = mockEnv([row('a', 'Gemini 渠道'), row('b', '备用渠道')]);
    const { result, cfg } = await withAIFallback(env, null, null, async (config) => {
      if (config.id === 'a') throw regionError;
      return config.id;
    });
    expect(result).toBe('b');
    expect(cfg.id).toBe('b');
  });

  it('限流、超时等普通故障也会尝试下一个渠道', async () => {
    const env = mockEnv([row('a', '渠道 A'), row('b', '渠道 B')]);
    let calls = 0;
    const { cfg } = await withAIFallback(env, null, null, async (config) => {
      calls += 1;
      if (config.id === 'a') throw new Error('AI 请求失败（渠道 A · 429）：rate limit exceeded');
      return config.id;
    });
    expect(calls).toBe(2);
    expect(cfg.id).toBe('b');
  });

  it('所有渠道都失败时抛出最后一个错误', async () => {
    const env = mockEnv([row('a', '渠道 A'), row('b', '渠道 B')]);
    await expect(
      withAIFallback(env, null, null, async () => {
        throw regionError;
      }),
    ).rejects.toThrow('location is not supported');
  });
});

describe('AI 故障通知模板', () => {
  const failures = [
    { name: 'Google Gemini', provider: 'gemini', model: 'gemini-2.5-flash', error: '<script>location is not supported</script>' },
  ];

  it('切换成功时说明故障渠道与接手渠道', () => {
    const mail = renderAIFailoverEmail({
      appName: 'InboxHQ',
      at: 1_800_000_000_000,
      failures,
      used: { name: 'OpenAI', provider: 'openai', model: 'gpt-4o-mini' },
      action: '改写正文',
      userEmail: 'admin@msfts.org',
    });
    expect(mail.subject).toContain('已切换');
    expect(mail.text).toContain('Google Gemini');
    expect(mail.text).toContain('OpenAI');
    expect(mail.text).toContain('改写正文');
    // 错误内容必须转义
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('全部不可用时给出明确提示', () => {
    const mail = renderAIFailoverEmail({ appName: 'InboxHQ', at: Date.now(), failures, used: null });
    expect(mail.subject).toContain('全部不可用');
    expect(mail.text).toContain('AI 功能暂时不可用');
  });
});
