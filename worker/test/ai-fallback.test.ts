import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { withAIFallback } from '../src/lib/ai';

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
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: rows }),
        }),
      }),
    },
    JWT_SECRET: 'x'.repeat(40),
  } as unknown as Env;
}

const regionError = new Error('AI 请求失败（Google Gemini · 400）：User location is not supported for the API use.');

describe('AI 渠道回退', () => {
  it('地区受限时自动切到下一个渠道', async () => {
    const env = mockEnv([row('a', 'Gemini 渠道'), row('b', '备用渠道')]);
    const { result, cfg } = await withAIFallback(env, null, null, async (config) => {
      if (config.id === 'a') throw regionError;
      return config.id;
    });
    expect(result).toBe('b');
    expect(cfg.id).toBe('b');
  });

  it('普通错误不触发渠道切换', async () => {
    const env = mockEnv([row('a', '渠道 A'), row('b', '渠道 B')]);
    let calls = 0;
    await expect(
      withAIFallback(env, null, null, async () => {
        calls += 1;
        throw new Error('正文过长');
      }),
    ).rejects.toThrow('正文过长');
    expect(calls).toBe(1);
  });

  it('所有渠道都地区受限时抛出最后一个错误', async () => {
    const env = mockEnv([row('a', '渠道 A'), row('b', '渠道 B')]);
    await expect(withAIFallback(env, null, null, async () => {
      throw regionError;
    })).rejects.toThrow('location is not supported');
  });
});
