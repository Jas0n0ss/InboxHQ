import PostalMime from 'postal-mime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileExtension, needsZipWrap } from '../../shared/attachments';
import type { Env } from '../src/env';
import { base64EncodedLength, bytesToStream, writeBase64Stream } from '../src/lib/base64';
import { buildMime, buildMimeStream } from '../src/lib/mime';
import { sendEmail, type OutgoingEmail } from '../src/lib/sender';
import { safeContentType, safeFilename } from '../src/lib/util';
import { crc32, zipSingleFile } from '../src/lib/zip';

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return concat(chunks);
}

async function base64Text(bytes: Uint8Array, chunkSize: number, lineLength: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  await writeBase64Stream(bytesToStream(bytes, chunkSize), async (chunk) => {
    chunks.push(chunk);
  }, { lineLength });
  return new TextDecoder().decode(concat(chunks));
}

describe('流式 base64', () => {
  it('与原生 base64 编码逐字节一致', async () => {
    for (const size of [0, 1, 2, 3, 4, 5, 75, 76, 77, 1000, 65537]) {
      const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 131 + 7) & 255);
      const expected = Buffer.from(bytes).toString('base64');
      for (const chunkSize of [1, 2, 3, 5, 17, 65536]) {
        expect(await base64Text(bytes, chunkSize, 0)).toBe(expected);
      }
    }
  });

  it('按 76 字符折行，且输出长度可提前计算', async () => {
    const bytes = Uint8Array.from({ length: 10000 }, (_, i) => (i * 17) & 255);
    const raw = Buffer.from(bytes).toString('base64');
    const expected = raw.replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
    const text = await base64Text(bytes, 37, 76);
    expect(text).toBe(expected);
    expect(new TextEncoder().encode(text).byteLength).toBe(base64EncodedLength(bytes.length, 76));
    expect(Math.max(...text.split('\r\n').map((line) => line.length))).toBeLessThanOrEqual(76);
    expect(text.endsWith('\r\n')).toBe(false);
  });
});

describe('发信格式兼容', () => {
  it('识别 Resend 不接受、需要自动打包的扩展名', () => {
    expect(fileExtension('Setup.EXE')).toBe('exe');
    expect(needsZipWrap('setup.exe')).toBe(true);
    expect(needsZipWrap('script.js')).toBe(true);
    expect(needsZipWrap('photo.png')).toBe(false);
    expect(needsZipWrap('archive.zip')).toBe(false);
    expect(needsZipWrap('no-extension')).toBe(false);
  });

  it('超长文件名截断后仍保留扩展名，MIME 类型不能注入请求头', () => {
    const name = safeFilename(`${'a'.repeat(200)}.zip`);
    expect(name.endsWith('.zip')).toBe(true);
    expect(name.length).toBe(180);
    expect(safeContentType('text/html\r\nX-Evil: 1')).toBe('application/octet-stream');
    expect(safeContentType('application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=utf-8')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });

  it('生成标准单文件 zip（存储方式、UTF-8 文件名、CRC 正确）', () => {
    const content = new TextEncoder().encode('alert("hi")');
    const zip = zipSingleFile('script.js', content, new Date(2024, 0, 2, 3, 4, 5));
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true)).toBe(0x0800);
    expect(view.getUint16(8, true)).toBe(0);
    expect(view.getUint32(14, true)).toBe(crc32(content));
    expect(view.getUint32(18, true)).toBe(content.byteLength);
    expect(view.getUint32(22, true)).toBe(content.byteLength);
    const nameLength = view.getUint16(26, true);
    const name = new TextDecoder().decode(zip.subarray(30, 30 + nameLength));
    expect(name).toBe('script.js');
    const dataStart = 30 + nameLength;
    expect(zip.subarray(dataStart, dataStart + content.byteLength)).toEqual(content);
    expect(view.getUint32(dataStart + content.byteLength, true)).toBe(0x02014b50);
  });

  it('MIME 流式归档不改变附件内容，长度与流一致', async () => {
    const content = Uint8Array.from({ length: 50000 }, (_, i) => (i * 13) & 255);
    const mail = {
      from: { name: '张三', address: 'zhangsan@example.com' },
      to: [{ name: '', address: 'lisi@example.com' }],
      cc: [],
      subject: '测试附件',
      messageId: 'mime-test@example.com',
      text: 'hello',
      html: null,
      attachments: [{ filename: '报告.txt', contentType: 'text/plain', size: content.byteLength, open: () => bytesToStream(content, 137) }],
    };
    const { stream, length } = buildMimeStream(mail);
    const bytes = await collect(stream);
    expect(bytes.byteLength).toBe(length);
    const parsed = await PostalMime.parse(bytes);
    expect(parsed.text?.trim()).toBe('hello');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].filename).toBe('报告.txt');
    const attached = typeof parsed.attachments[0].content === 'string' ? new TextEncoder().encode(parsed.attachments[0].content) : new Uint8Array(parsed.attachments[0].content);
    expect(attached).toEqual(content);
  });

  it('同步版 buildMime 仍然生成可解析的 MIME', async () => {
    const content = new TextEncoder().encode('hello');
    const mime = buildMime({
      from: { name: '', address: 'a@example.com' },
      to: [{ name: '', address: 'b@example.com' }],
      cc: [],
      subject: 'test',
      messageId: 'sync@example.com',
      text: 'hi',
      html: null,
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', content }],
    });
    const parsed = await PostalMime.parse(new TextEncoder().encode(mime));
    expect(parsed.text?.trim()).toBe('hi');
    expect(parsed.attachments[0]?.filename).toBe('a.txt');
  });
});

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

const originalFetch = globalThis.fetch;
const originalFixedLengthStream = (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream;

afterEach(() => {
  globalThis.fetch = originalFetch;
  (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream = originalFixedLengthStream;
});

function mockResend() {
  (globalThis as unknown as { FixedLengthStream?: unknown }).FixedLengthStream = TestFixedLengthStream;
  const requests: { body: string; headers: Record<string, string> }[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const body = await request.text();
    requests.push({ body, headers: Object.fromEntries(request.headers.entries()) });
    return new Response(JSON.stringify({ id: 'email_test_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return requests;
}

function resendMail(filename: string, content: Uint8Array): OutgoingEmail {
  return {
    from: { name: 'InboxHQ', address: 'sender@example.com' },
    to: [{ name: '', address: 'receiver@example.com' }],
    cc: [],
    bcc: [],
    subject: '附件测试',
    text: '正文',
    html: null,
    headers: { 'X-Entity-Ref-ID': 'idem-test' },
    attachments: [
      {
        filename,
        contentType: 'application/octet-stream',
        content,
        srcKey: null,
        sourceKey: null,
        size: content.byteLength,
      },
    ],
  };
}

const resendEnv = { SEND_PROVIDER: 'resend', RESEND_API_KEY: 're_test' } as unknown as Env;

describe('Resend 发信请求', () => {
  it('流式构造 JSON，附件内容为 base64 且不传 content_type', async () => {
    const requests = mockResend();
    const content = new Uint8Array([1, 2, 3, 4, 250, 251]);
    const result = await sendEmail(resendEnv, resendMail('数据.bin', content));
    expect(result.providerId).toBe('email_test_1');
    expect(requests).toHaveLength(1);
    const payload = JSON.parse(requests[0].body) as { attachments: { filename: string; content: string; content_type?: string }[] };
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0].filename).toBe('数据.bin');
    expect(payload.attachments[0].content_type).toBeUndefined();
    expect(Buffer.from(payload.attachments[0].content, 'base64')).toEqual(Buffer.from(content));
  });

  it('遇到发信渠道不支持的扩展名时自动打成 zip 再发送', async () => {
    const requests = mockResend();
    const content = new TextEncoder().encode('console.log(1)');
    const result = await sendEmail(resendEnv, resendMail('script.js', content));
    expect(result.attachments[0].filename).toBe('script.js.zip');
    const payload = JSON.parse(requests[0].body) as { attachments: { filename: string; content: string }[] };
    const zip = Buffer.from(payload.attachments[0].content, 'base64');
    expect(zip.subarray(0, 4).toString('hex')).toBe('504b0304');
    expect(result.attachments[0].content?.subarray(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
  });
});
