/**
 * 附件相关的前后端共用约定。
 *
 * 发信渠道（Resend）限制整封邮件为 40MB，其中附件按 base64 编码后的体积计算。
 * 原始附件总量限制在 25MB，给正文、MIME 头和 base64 膨胀留出余量。
 */
export const MAX_ATTACHMENT_FILE_SIZE = 25 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_SIZE = 25 * 1024 * 1024;

/**
 * 带附件达到这个大小时，写信台直接在当前请求里发信，不走服务端「撤销发送」的
 * waitUntil 队列：大附件再加上撤销等待很容易超过 Worker 的后台执行时限。
 */
export const UNDO_SEND_BYPASS_SIZE = 8 * 1024 * 1024;

/**
 * Resend 不能直接发送的扩展名（https://resend.com/docs/knowledge-base/what-attachment-types-are-not-supported）。
 * 这类文件发送时会自动装进一个 zip，保证任何格式都能发出去。
 */
export const ZIP_WRAP_EXTENSIONS = [
  'adp', 'app', 'asp', 'bas', 'bat', 'cer', 'chm', 'cmd', 'com', 'cpl', 'crt', 'csh', 'der', 'exe', 'fxp',
  'gadget', 'hlp', 'hta', 'inf', 'ins', 'isp', 'its', 'js', 'jse', 'ksh', 'lib', 'lnk', 'mad', 'maf', 'mag',
  'mam', 'maq', 'mar', 'mas', 'mat', 'mau', 'mav', 'maw', 'mda', 'mdb', 'mde', 'mdt', 'mdw', 'mdz', 'msc',
  'msh', 'msh1', 'msh2', 'mshxml', 'msh1xml', 'msh2xml', 'msi', 'msp', 'mst', 'ops', 'pcd', 'pif', 'plg',
  'prf', 'prg', 'reg', 'scf', 'scr', 'sct', 'shb', 'shs', 'sys', 'ps1', 'ps1xml', 'ps2', 'ps2xml', 'psc1',
  'psc2', 'tmp', 'url', 'vb', 'vbe', 'vbs', 'vps', 'vsmacros', 'vss', 'vst', 'vsw', 'vxd', 'ws', 'wsc', 'wsf',
  'wsh', 'xnk',
] as const;

const ZIP_WRAP_SET = new Set<string>(ZIP_WRAP_EXTENSIONS);

/** 文件名的最后一段扩展名（小写，不含点） */
export function fileExtension(name: string): string {
  const base = (name || '').toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
}

/** 发送时是否需要自动打包成 zip */
export function needsZipWrap(filename: string): boolean {
  return ZIP_WRAP_SET.has(fileExtension(filename));
}
