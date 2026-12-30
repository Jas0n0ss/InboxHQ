import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEnv, Env } from '../src/env';
import { HttpError } from '../src/lib/auth';
import composeRoutes from '../src/routes/compose';

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expected: number) {
    let total = 0;
    super({
      transform(chunk, controller) {
        total += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        if (total !== expected) throw new Error(`FixedLengthStream 长度不一致：${total} != ${expected}`);
      },
    });
  }
}

const originalFixedLengthStream = (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream;
afterEach(() => {
  (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream = originalFixedLengthStream;
});

function buildApp(store: Map<string, Uint8Array>) {
  (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream = TestFixedLengthStream;
  const bucket = {
    put: async (key: string, value: Uint8Array | ArrayBuffer | string | ReadableStream | null) => {
      if (value instanceof ReadableStream) {
        store.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
      } else if (value instanceof Uint8Array) {
        store.set(key, value);
      } else if (value instanceof ArrayBuffer) {
        store.set(key, new Uint8Array(value));
      } else if (typeof value === 'string') {
        store.set(key, new TextEncoder().encode(value));
      } else {
        store.set(key, new Uint8Array());
      }
      return {};
    },
  };
  const env = { BUCKET: bucket } as unknown as Env;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'usr_test', email: 'test@example.com', name: 'Test', role: 'member', default_from: null, via: 'jwt' });
    await next();
  });
  app.onError((err, c) => (err instanceof HttpError ? c.json({ error: err.message }, err.status as 400) : c.json({ error: String(err) }, 500)));
  app.route('/compose', composeRoutes);
  return { app, env };
}

describe('附件上传', () => {
  it('直接把请求体流式写入 R2，文件名与类型正确', async () => {
    const store = new Map<string, Uint8Array>();
    const { app, env } = buildApp(store);
    const content = Uint8Array.from({ length: 70000 }, (_, i) => (i * 7) & 255);
    const res = await app.request(
      '/compose/upload',
      {
        method: 'POST',
        headers: {
          'X-File-Name': encodeURIComponent('一个很长很长的附件.7z'),
          'Content-Type': 'application/x-7z-compressed',
          'Content-Length': String(content.byteLength),
        },
        body: content,
      },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { files: { key: string; filename: string; mime: string; size: number }[] };
    expect(data.files).toHaveLength(1);
    expect(data.files[0].filename).toBe('一个很长很长的附件.7z');
    expect(data.files[0].mime).toBe('application/x-7z-compressed');
    expect(data.files[0].size).toBe(content.byteLength);
    expect(data.files[0].key.startsWith('uploads/usr_test/')).toBe(true);
    expect(store.get(data.files[0].key)).toEqual(content);
  });

  it('空文件也能上传', async () => {
    const store = new Map<string, Uint8Array>();
    const { app, env } = buildApp(store);
    const res = await app.request(
      '/compose/upload',
      {
        method: 'POST',
        headers: { 'X-File-Name': 'empty.txt', 'Content-Type': 'text/plain', 'Content-Length': '0' },
        body: new Uint8Array(0),
      },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { files: { key: string; size: number }[] };
    expect(data.files[0].size).toBe(0);
    expect(store.get(data.files[0].key)?.byteLength).toBe(0);
  });

  it('?raw=1 时即使 Content-Type 是 multipart 也按原始请求体处理', async () => {
    const store = new Map<string, Uint8Array>();
    const { app, env } = buildApp(store);
    const content = new TextEncoder().encode('hello');
    const res = await app.request(
      '/compose/upload?raw=1',
      {
        method: 'POST',
        headers: {
          'X-File-Name': 'multipart-looking.bin',
          'Content-Type': 'multipart/form-data; boundary=----not-a-form',
          'Content-Length': String(content.byteLength),
        },
        body: content,
      },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { files: { key: string; filename: string }[] };
    expect(data.files[0].filename).toBe('multipart-looking.bin');
    expect(store.get(data.files[0].key)).toEqual(content);
  });

  it('按 Content-Length 提前拒绝超过 25MB 的文件', async () => {
    const store = new Map<string, Uint8Array>();
    const { app, env } = buildApp(store);
    const res = await app.request(
      '/compose/upload',
      {
        method: 'POST',
        headers: { 'X-File-Name': 'huge.bin', 'Content-Type': 'application/octet-stream', 'Content-Length': String(26 * 1024 * 1024) },
        body: new Uint8Array(10),
      },
      env,
    );
    expect(res.status).toBe(413);
    expect(store.size).toBe(0);
  });
});
