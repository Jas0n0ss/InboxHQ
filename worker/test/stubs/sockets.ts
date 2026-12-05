/**
 * Vitest 里没有 Workers 的 cloudflare:sockets 模块。
 * 单元测试只覆盖纯函数（状态合并、邮件模板），不会真的建立连接。
 */
export function connect(): never {
  throw new Error('cloudflare:sockets is not available in unit tests');
}
