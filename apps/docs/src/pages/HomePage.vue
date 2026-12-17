<script setup lang="ts">
import CodeBlock from '../components/CodeBlock.vue';
import { REPO_NAME, REPO_URL } from '../data/repo';

const emit = defineEmits<{ navigate: [path: string] }>();

const quickStart = `import { createExpressionEngine, snapshotProvider } from '@lc-expr/core';
import { registerStandardFunctions } from '@lc-expr/functions';

// 1. 函数注册表：标准函数 → 不可变快照
const registry = registerStandardFunctions().buildSnapshot();

// 2. 平台策略：命名空间、函数、属性读取面的上界（缺省即全部拒绝）
const policy = {
  tenantId: 't-1',
  policyVersion: '2026-12-16.1',
  userId: 'svc-render',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map((d) => d.name),
  allowedProperties: [
    { namespace: 'page', pathPattern: '**', access: 'read' as const },
    { namespace: 'form', pathPattern: '**', access: 'read' as const },
    { namespace: 'env', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 50,
};

// 3. 数据源：只读快照（路径级读取，按命名空间记版本）
const scope = snapshotProvider({
  values: {
    page: {
      user: { age: 20, enabled: true, name: '张三' },
      rows: [{ age: 17, name: 'a' }, { age: 20, name: 'b' }, { age: 30, name: 'c' }],
    },
    form: {},
    env: {},
  },
  versions: { page: 1, form: 1, env: 1 },
});

// 4. 引擎实例：每个租户/场景一次，装配期校验失败抛 EngineConfigError
const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });

// 5. 编译（配置期）：失败不抛异常，返回结构化诊断
const compiled = engine.compile('page.user.age >= 18 && page.user.enabled', {
  profile: 'pure-sync',
  expectedType: { kind: 'primitive', name: 'boolean' },
});

if (!compiled.success) {
  console.error(compiled.diagnostics.map((d) => \`\${d.code}@\${d.span?.start.offset}: \${d.message}\`));
} else {
  // 6. 执行上下文：必须由工厂创建，grant + scope + profile + tenantId 缺一即 CONTEXT_INVALID
  const ctx = engine.createContext({
    profile: 'pure-sync',
    grant: {
      subjectId: 'u-1',
      tenantId: 't-1',
      profile: 'pure-sync',
      namespaces: ['page', 'form', 'env'],
      functions: registry.definitions.map((d) => d.name),
      capabilities: [],
      propertyRules: policy.allowedProperties,
      policyVersion: policy.policyVersion,
    },
    scope,
    expression: compiled.artifact!,
    traceId: 'trace-1',
    tenantId: 't-1',
  });

  if (ctx.ok) {
    const outcome = engine.evaluateSync(compiled.artifact!, ctx.value);
    if (outcome.ok) console.log(outcome.value); // true
    else console.error(outcome.error.code, outcome.error.message);
  }
}`;

const pipeExample = `// 过滤 + 映射：page.rows |> filter(...) |> map(...)
const compiled = engine.compile(
  'page.rows |> filter(r => r.age >= 18) |> map(r => r.name)',
  {
    profile: 'transform',
    expectedType: { kind: 'array', element: { kind: 'primitive', name: 'string' } },
  },
);`;

const steps = [
  { n: '01', title: '建 Registry', desc: '标准函数 + 租户自定义函数，全部走 createRegistryBuilder 注册并冻结为快照。', path: '/concepts' },
  { n: '02', title: '建引擎', desc: 'createExpressionEngine 接收 languageVersion / registry / policy / scope，装配期一次性校验。', path: '/api' },
  { n: '03', title: '编译', desc: 'engine.compile 走 lex → parse → analyze → 产物装配，失败返回 Diagnostic 数组而不是抛异常。', path: '/api' },
  { n: '04', title: '建上下文', desc: 'engine.createContext 用 grant / scope / profile / tenantId 组装 ExecutionContext，fail-closed。', path: '/api' },
  { n: '05', title: '执行', desc: 'engine.evaluateSync 或 evaluateAsync 返回 Result：成功为值，失败为结构化 ExpressionError。', path: '/api' },
  { n: '06', title: '处理结果', desc: '按 code 分支：授权类提示、类型类标红、预算类降级；统计从 ctx.budget.snapshot() 取。', path: '/concepts' },
];

const packages = [
  { name: '@lc-expr/core', desc: '引擎核心：词法、语法、AST、编译器、解释器、安全与预算', path: '/packages' },
  { name: '@lc-expr/functions', desc: '标准函数库（36 个内置函数，含 10 个高阶原语）', path: '/functions' },
  { name: '@lc-expr/docs', desc: '本文件站：API 文档、标准函数库、语法速查与表达式实验台', path: '/packages' },
];
</script>

<template>
  <section class="hero">
    <h1>表达式引擎文档</h1>
    <p>
      低代码平台企业级表达式引擎：纯 TypeScript 实现、AST 解释执行、不依赖 eval / new Function。
      本文件站覆盖核心 API 用法与示例、DSL 语法、标准函数库与错误码，并内置一个可直接运行的表达式实验台。
    </p>
    <div class="hero-actions">
      <button type="button" class="btn primary" @click="emit('navigate', '/playground')">打开表达式实验台</button>
      <button type="button" class="btn" @click="emit('navigate', '/api')">查看 API 参考</button>
      <button type="button" class="btn" @click="emit('navigate', '/functions')">标准函数库</button>
      <a class="btn" :href="REPO_URL" target="_blank" rel="noopener noreferrer" :title="`GitHub 仓库：${REPO_NAME}`">
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="currentColor">
          <path
            d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.42 7.42 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
          />
        </svg>
        GitHub 仓库
      </a>
    </div>
  </section>

  <h2 id="quickstart">快速开始</h2>
  <p>
    下面是最小可运行流程：装配 Registry 与策略 → 创建引擎 → 编译表达式 → 创建执行上下文 → 同步求值。
    示例与 <code>@lc-expr/core</code> 的测试用例保持同一形态，可直接复制到 Node 或浏览器工程。
  </p>
  <CodeBlock :code="quickStart" title="minimal.ts" />

  <div class="callout">
    <strong>六步流程：</strong>Registry 快照 → 引擎实例 → 编译产物 → 执行上下文 → 求值 → Result 分支。
    引擎在装配期完成全部配置校验（失败抛 <code>EngineConfigError</code>）；编译与求值永不抛异常，一律返回诊断或 <code>Result</code>。
  </div>

  <h2 id="steps">六步拆解</h2>
  <div class="card-grid">
    <div v-for="s in steps" :key="s.n" class="card clickable" @click="emit('navigate', s.path)">
      <h3><span class="mono muted">{{ s.n }}</span> {{ s.title }}</h3>
      <p>{{ s.desc }}</p>
    </div>
  </div>

  <h2 id="pipe">管道与高阶函数示例</h2>
  <p>
    <code>value |> fn(a)</code> 等价于 <code>fn(value, a)</code>：输入固定注入第 0 个实参位。
    高阶函数（<code>filter</code>、<code>map</code>、<code>reduce</code> 等）的 <code>higherOrder</code> 参数位
    接受箭头函数或已绑定的函数值；箭头函数本身也是一等值，可用 <code>const</code> 绑定后在值位置传递与调用
    （如 <code>const double = x =&gt; x * 2; double(21)</code>）。
  </p>
  <CodeBlock :code="pipeExample" title="pipe.ts" />

  <h2 id="workspace">工作区结构</h2>
  <p>本仓库以 npm workspaces 组织：</p>
  <div class="table-wrap">
    <table>
      <thead>
        <tr><th>包</th><th>职责</th><th>文档</th></tr>
      </thead>
      <tbody>
        <tr v-for="p in packages" :key="p.name">
          <td><code>{{ p.name }}</code></td>
          <td>{{ p.desc }}</td>
          <td><a href="javascript:void(0)" @click="emit('navigate', p.path)">查看</a></td>
        </tr>
      </tbody>
    </table>
  </div>

  <div class="callout warn">
    <strong>没有"关闭安全"的开关：</strong>
    未在策略中声明的命名空间、函数、属性路径一律拒绝（fail-closed）。
    想快速试表达式，直接去
    <a href="javascript:void(0)" @click="emit('navigate', '/playground')">表达式实验台</a>，
    那里已经配好了一套只读的演示策略与上下文。
  </div>
</template>
