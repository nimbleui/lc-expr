import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

export default defineConfig({
  // 相对路径产物：解压后可直接本地打开，也可部署到任意子路径
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      // 直接引用工作区源码：文档与实验台始终跟最新实现同步，无需先跑包构建
      '@lowcode-expr/core': path.resolve(repoRoot, 'packages/expression-core/src/index.ts'),
      '@lowcode-expr/functions': path.resolve(repoRoot, 'packages/expression-functions/src/index.ts'),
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
