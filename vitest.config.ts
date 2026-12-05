import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Worker 运行时模块，测试里用桩替代；健康检查测试只覆盖纯函数
      'cloudflare:sockets': fileURLToPath(new URL('./worker/test/stubs/sockets.ts', import.meta.url)),
    },
  },
});
