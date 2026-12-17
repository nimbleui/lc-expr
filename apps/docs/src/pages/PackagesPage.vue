<script setup lang="ts">
import CodeBlock from '../components/CodeBlock.vue';

const pkgs = [
  {
    name: '@lowcode-expr/core',
    dir: 'packages/expression-core',
    desc: '引擎核心：词法、语法、AST、编译器、解释器、安全与预算。纯 TypeScript，不依赖 Vue / DOM / 网络库。',
    exports: ['createExpressionEngine', 'snapshotProvider / lazyProvider', 'createRegistryBuilder', 'parse / lex / analyze', 'childrenOf / parseNode / serializeAst', 'parseCacheKey / createLruCache', 'assertSafeKey / sha256Hex'],
  },
  {
    name: '@lowcode-expr/functions',
    dir: 'packages/expression-functions',
    desc: '标准函数库：36 个内置函数（含 map / filter / reduce 等 10 个高阶原语），以 functions.manifest.json 为唯一权威。',
    exports: ['registerStandardFunctions', 'getManifest', 'implementations'],
  },
  {
    name: '@lowcode-expr/adapter',
    dir: 'packages/expression-adapter',
    desc: '平台上下文适配：page / component / event / api / form / dependency / config / functions 八面，含增量调度器。',
    exports: ['assembleScopeSnapshot', 'compileBinding / evaluateBinding', 'compileCondition / evaluateCondition', 'compileApiMapping', 'createDependencyGraph', 'createIncrementalScheduler'],
  },
  {
    name: '@lowcode-expr/worker',
    dir: 'packages/expression-worker',
    desc: '隔离计算：Worker 协议判定与传输载体分离（内存对 / worker_threads / 浏览器 Worker）。',
    exports: ['createChannelPair', 'createExpressionWorker', 'createWorkerHost', 'checkInboundValue'],
  },
  {
    name: '@lowcode-expr/editor',
    dir: 'packages/expression-editor',
    desc: '编辑器能力：高亮、面板、预览、调试、补全、诊断、hover、格式化、条件构建器；不依赖 Vue / DOM / monaco 运行时。',
    exports: ['createExpressionEditor'],
  },
  {
    name: '@lowcode-expr/server',
    dir: 'packages/expression-server',
    desc: '服务端运行时：传输无关的评估入口，租户标识必须来自可信平台上下文。',
    exports: ['createServerRuntime', 'createRuntimeMetrics'],
  },
  {
    name: '@lowcode-expr/consistency',
    dir: 'packages/expression-consistency',
    desc: '四端一致性差分矩阵 harness：CI / 对账用，不进入 Core 运行时依赖树。',
    exports: ['runDifferentialMatrix', 'diffOutcomes', 'formatReport'],
  },
  {
    name: '@lowcode-expr/testkit',
    dir: 'packages/expression-testkit',
    desc: '一致性断言工具与 golden vectors（附录 A 逐行 × 附录 E 逐码）。',
    exports: ['semanticsVectors', 'assertDiagnostics', 'assertRuntime'],
  },
  {
    name: '@lowcode-expr/docs',
    dir: 'apps/docs',
    desc: '本文件站：API 文档、标准函数库、DSL 语法、错误码与表达式实验台（Vite + Vue 3）。',
    exports: ['npm run dev -w @lowcode-expr/docs', 'npm run build -w @lowcode-expr/docs'],
  },
];

const layout = `apps/
  docs/                    # 本文档站（Vite + Vue 3）
    src/pages/             # 快速开始 / 核心概念 / API / 语法 / 函数 / 错误码 / 包 / 实验台
    src/playground/        # 实验台执行器（直接引用工作区源码）
packages/
  expression-core/         # 引擎核心
  expression-functions/    # 标准函数库
  expression-adapter/      # 平台适配
  expression-worker/       # 隔离计算
  expression-editor/       # 编辑器能力
  expression-server/       # 服务端运行时
  expression-consistency/  # 四端一致性
  expression-testkit/      # 测试工具`;
</script>

<template>
  <h1>包与架构</h1>
  <p class="lead">仓库以 npm workspaces 组织，核心包 <code>@lowcode-expr/core</code> 保持零框架依赖，其余包按职责分层。</p>

  <h2 id="layers">分层关系</h2>
  <CodeBlock
    lang="text"
    title="layers"
    :code="`应用层   组件设计器 / 表单引擎 / 事件链 / API 管理 / 流程设计器
              │
适配层    @lowcode-expr/adapter（page / form / event / api 绑定）   @lowcode-expr/editor（编辑器）
              │
运行时    @lowcode-expr/core（lex → parse → analyze → 解释执行）
          @lowcode-expr/functions（标准函数）  @lowcode-expr/worker（隔离）  @lowcode-expr/server（服务端）
              │
质量      @lowcode-expr/testkit（golden vectors）  @lowcode-expr/consistency（四端差分）`"
  />

  <h2 id="packages">包清单</h2>
  <div v-for="p in pkgs" :key="p.name" class="api-item">
    <h3><code class="mono">{{ p.name }}</code> <span class="badge hint">{{ p.dir }}</span></h3>
    <p>{{ p.desc }}</p>
    <div class="chips">
      <span v-for="e in p.exports" :key="e" class="chip">{{ e }}</span>
    </div>
  </div>

  <h2 id="layout">目录结构</h2>
  <CodeBlock :code="layout" lang="text" title="workspace" />

  <h2 id="docs-dev">文档站开发</h2>
  <CodeBlock
    title="terminal"
    lang="bash"
    :code="`# 启动文档站（默认 http://localhost:5173）
npm run dev -w @lowcode-expr/docs

# 构建静态产物到 apps/docs/dist
npm run build -w @lowcode-expr/docs

# 本地预览构建产物
npm run preview -w @lowcode-expr/docs`"
  />
  <p class="small muted">
    文档站通过 Vite alias 直接引用 <code>packages/expression-core/src/index.ts</code> 与
    <code>packages/expression-functions/src/index.ts</code>，实验台运行的就是引擎源码本身。
  </p>
</template>
