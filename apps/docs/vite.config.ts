import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      // 直接引用工作区源码：文档与实验台始终跟最新实现同步，无需先跑包构建
      '@expression/core': path.resolve(repoRoot, 'packages/expression-core/src/index.ts'),
      '@expression/functions': path.resolve(repoRoot, 'packages/expression-functions/src/index.ts'),
    },
  },
  server: {
    fs: { allow: [repoRoot] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
