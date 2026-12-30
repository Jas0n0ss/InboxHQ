/**
 * 待发附件的统一描述与发信渠道适配。
 *
 * 附件内容可以来自 R2（发送时流式读取，避免整封邮件驻留内存），
 * 也可以已经在内存里（SMTP 网关上传的原文、需要自动打包的附件）。
 */
import { MAX_ATTACHMENT_FILE_SIZE, MAX_ATTACHMENT_TOTAL_SIZE, needsZipWrap } from '../../../shared/attachments';
import type { Env } from '../env';
import { HttpError } from './auth';
import { bytesToStream } from './base64';
import { safeContentType, safeFilename } from './util';
import { zipSingleFile } from './zip';

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  /** 内容已在内存里；为空时从 srcKey 读取 */
  content: Uint8Array | null;
  /** R2 中的源文件路径 */
  srcKey: string | null;
  /** 发送成功后要清理的上传临时文件 */
  sourceKey?: string | null;
  size: number;
}

const MAX_FILE_MB = Math.round(MAX_ATTACHMENT_FILE_SIZE / 1024 / 1024);
const MAX_TOTAL_MB = Math.round(MAX_ATTACHMENT_TOTAL_SIZE / 1024 / 1024);

export function validateAttachments(list: OutgoingAttachment[]): void {
  let total = 0;
  for (const a of list) {
    if (a.size > MAX_ATTACHMENT_FILE_SIZE) {
      throw new HttpError(413, `附件「${a.filename}」超过 ${MAX_FILE_MB}MB`);
    }
    total += a.size;
    if (total > MAX_ATTACHMENT_TOTAL_SIZE) {
      throw new HttpError(413, `附件总大小超过 ${MAX_TOTAL_MB}MB，请减少附件或改用云盘链接`);
    }
  }
}

/** 取附件内容的可读流（R2 对象或内存字节） */
export async function openAttachmentStream(env: Env, a: OutgoingAttachment): Promise<ReadableStream<Uint8Array>> {
  if (a.content) return bytesToStream(a.content);
  if (!a.srcKey) throw new HttpError(404, `附件不存在：${a.filename}`);
  const obj = await env.BUCKET.get(a.srcKey);
  if (!obj) throw new HttpError(404, `附件不存在：${a.filename}`);
  return obj.body;
}

/**
 * Resend 不接受某些扩展名。这里把这类文件装进 zip（内容不变），
 * 其余附件原样保留，发送时仍从 R2 流式读取。
 */
export async function prepareResendAttachments(env: Env, list: OutgoingAttachment[]): Promise<OutgoingAttachment[]> {
  return Promise.all(
    list.map(async (a) => {
      if (!needsZipWrap(a.filename)) return a;
      let bytes = a.content;
      if (!bytes) {
        if (!a.srcKey) throw new HttpError(404, `附件不存在：${a.filename}`);
        const obj = await env.BUCKET.get(a.srcKey);
        if (!obj) throw new HttpError(404, `附件不存在：${a.filename}`);
        bytes = new Uint8Array(await obj.arrayBuffer());
      }
      let zip: Uint8Array;
      try {
        zip = zipSingleFile(a.filename, bytes);
      } catch (e) {
        throw new HttpError(413, `附件「${a.filename}」无法自动打包：${(e as Error).message}`);
      }
      return {
        filename: safeFilename(`${a.filename}.zip`),
        contentType: 'application/zip',
        content: zip,
        srcKey: null,
        sourceKey: a.sourceKey ?? a.srcKey,
        size: zip.byteLength,
      };
    }),
  );
}

/** 统一整理调用方传进来的附件描述 */
export function normalizeAttachment(input: {
  filename: string;
  contentType?: string | null;
  content?: Uint8Array | null;
  srcKey?: string | null;
  sourceKey?: string | null;
  size?: number;
}): OutgoingAttachment {
  const content = input.content ?? null;
  const size = content ? content.byteLength : input.size ?? 0;
  return {
    filename: safeFilename(input.filename || (input.srcKey ? input.srcKey.split('/').pop() || 'file' : 'file')),
    contentType: safeContentType(input.contentType),
    content,
    srcKey: input.srcKey ?? null,
    sourceKey: input.sourceKey ?? input.srcKey ?? null,
    size,
  };
}
