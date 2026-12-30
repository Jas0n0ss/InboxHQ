/**
 * 流式 base64 编码：把文件从 R2 读出来直接编码进 JSON / MIME，
 * 不需要先把整个附件读进内存，也不会有「原文 + base64 + JSON」多份拷贝。
 */
import { bytesToBase64 } from './util';

const enc = new TextEncoder();

/** base64 编码后的字节数；lineLength > 0 时按每行 lineLength 个字符插入 CRLF */
export function base64EncodedLength(size: number, lineLength = 0): number {
  if (size <= 0) return 0;
  const raw = Math.ceil(size / 3) * 4;
  if (!lineLength) return raw;
  return raw + Math.max(0, Math.ceil(raw / lineLength) - 1) * 2;
}

/**
 * 读取 source，把 base64 文本交给 write。
 * 输出保持块级流式，不会构建完整字符串；lineLength 为 76 时得到 RFC 2045 折行格式。
 */
export async function writeBase64Stream(
  source: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array) => Promise<void>,
  { lineLength = 0 }: { lineLength?: number } = {},
): Promise<void> {
  const reader = source.getReader();
  let carry = new Uint8Array(0);
  let pending = '';

  const emitLineSafe = async (final: boolean) => {
    if (!lineLength) return;
    if (pending.length > lineLength) {
      // 至少留一行不输出，最后一块才知道要不要结尾的 CRLF
      const lines = Math.floor((pending.length - 1) / lineLength);
      const cut = lines * lineLength;
      const text = pending.slice(0, cut).replace(new RegExp(`(.{${lineLength}})`, 'g'), '$1\r\n');
      pending = pending.slice(cut);
      await write(enc.encode(text));
    }
    if (final && pending.length) {
      const text = pending;
      pending = '';
      await write(enc.encode(text));
    }
  };

  const emit = async (b64: string) => {
    if (!lineLength) {
      await write(enc.encode(b64));
      return;
    }
    pending += b64;
    await emitLineSafe(false);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      let chunk = value;
      if (carry.length) {
        const merged = new Uint8Array(carry.length + chunk.length);
        merged.set(carry);
        merged.set(chunk, carry.length);
        chunk = merged;
      }
      const usable = chunk.length - (chunk.length % 3);
      if (usable > 0) await emit(bytesToBase64(chunk.subarray(0, usable)));
      carry = chunk.slice(usable);
    }
    if (carry.length) await emit(bytesToBase64(carry));
    await emitLineSafe(true);
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    reader.releaseLock();
  }
}

/** 把一个字节数组包装成可分块读取的流 */
export function bytesToStream(bytes: Uint8Array, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}
