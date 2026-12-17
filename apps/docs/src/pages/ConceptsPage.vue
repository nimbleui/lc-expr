<script setup lang="ts">
import { PROFILE_BASELINES } from '@lowcode-expr/core';
import CodeBlock from '../components/CodeBlock.vue';

const profileRows = Object.entries(PROFILE_BASELINES).map(([name, b]) => ({
  name,
  timeoutMs: b.timeoutMs,
  maxSteps: b.maxSteps,
  maxFunctionCalls: b.maxFunctionCalls,
  maxCallbackInvocations: b.maxCallbackInvocations,
  maxArrayLength: b.maxArrayLength,
  asyncTasks: b.maxAsyncTasks,
}));

const profileNotes: Record<string, string> = {
  'pure-sync': '纯同步取值 / 布尔判断；无回调额度',
  condition: '条件判断，结果约束为布尔',
  template: '模板字符串插值',
  transform: '数据变换：数组、对象、管道与高阶函数',
  validator: '表单校验规则',
  'async-read': '受控异步读取，仅允许 async 函数与 await',
};

const customFn = `import { createRegistryBuilder } from '@lowcode-expr/core';

const builder = createRegistryBuilder();

const res = builder.register({
  name: 'isAdult',
  version: '1.0.0',
  description: '是否成年（age 为周岁整数）',
  category: 'business',
  params: [{ name: 'age', type: { kind: 'primitive', name: 'number' }, required: true }],
  returns: { kind: 'primitive', name: 'boolean' },
  pure: true,
  async: false,
  trust: 'builtin',
  allowedProfiles: ['pure-sync', 'condition', 'validator', 'transform'],
  requiredCapabilities: [],
  cost: 1,
  execute: ([age]) => (age as number) >= 18,
});

if (!res.ok) console.error(res.error.code); // 注册返回 Result，不抛异常

// 把自定义函数并入标准函数，冻结成快照交给引擎
const registry = registerStandardFunctions().extend(builder).buildSnapshot();`;

const scopeSnapshot = `import { snapshotProvider } from '@lowcode-expr/core';

const scope = snapshotProvider({
  values: {
    page: { user: { name: '张三', age: 20 }, rows: [{ name: 'a', age: 17 }] },
    form: { status: 'active' },
    env: { locale: 'zh-CN' },
  },
  versions: { page: 1, form: 1, env: 1 }, // 命名空间级版本，用于失效与缓存
});`;

const scopeLazy = `import { lazyProvider } from '@lowcode-expr/core';

const scope = lazyProvider({
  namespaces: ['page', 'form', 'env'],        // 装配期冻结，运行期不可增删
  read: (ns, path) => pageStore.readPath(ns, path), // { status: 'ok', value } | { status: 'missing' } | { status: 'denied' }
  version: (ns) => pageStore.versionOf(ns),
});`;

const policyGrant = `const policy = {
  tenantId: 't-1',
  policyVersion: '2026-12-16.1',   // 必填，参与指纹
  userId: 'svc-render',            // 仅审计归属，不参与授权判定
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],   // 缺省 = 全部拒绝
  allowedFunctions: ['filter', 'map', 'formatNumber', 'isEmpty'],
  allowedProperties: [
    { namespace: 'page', pathPattern: 'user.*', access: 'read' },
    { namespace: 'page', pathPattern: 'rows', access: 'read' },
    { namespace: 'page', pathPattern: 'rows[*].age', access: 'read' },
    { namespace: 'page', pathPattern: 'rows[*].name', access: 'read' },
  ],
  maxExecutionTime: 50,
};

const grant = {
  subjectId: 'u-1',
  tenantId: 't-1',
  profile: 'transform',            // 必须与本次 profile 一致，否则 PROFILE_MISMATCH
  namespaces: ['page', 'form', 'env'],
  functions: ['filter', 'map', 'formatNumber', 'isEmpty'],
  capabilities: [],                // 缺省为空集；带 requiredCapabilities 的函数会被拒
  propertyRules: policy.allowedProperties,
  policyVersion: policy.policyVersion,
};`;

const resultHandling = `// 编译面：Diagnostic[]，按 severity 判成败
const compiled = engine.compile(source, { profile: 'transform' });
if (!compiled.success) {
  for (const d of compiled.diagnostics) {
    console.log(d.severity, d.code, d.phase, d.message, d.span?.start);
  }
}

// 执行面：Result<ExpressionValue>
const outcome = engine.evaluateSync(compiled.artifact!, ctx);
if (outcome.ok) {
  useValue(outcome.value);
} else {
  // outcome.error 是 ExpressionError：code / phase / message / details / span
  if (outcome.error.code === 'ACCESS_DENIED') showAuthHint(outcome.error);
}`;

const bindingFields = [
  ['languageVersion', 'DSL 语言版本，如 1.0'],
  ['compilerVersion', '编译器版本（Core 自证，宿主不可注入）'],
  ['runtimeVersion', '解释执行语义版本'],
  ['profile', '六档执行档位之一'],
  ['registryFingerprint', '函数注册表快照指纹'],
  ['policyFingerprint', '安全策略指纹'],
  ['contextFingerprint', '上下文 Schema / 命名空间指纹'],
  ['sourceHash', '源码 UTF-8 的 SHA-256'],
];
</script>

<template>
  <h1>核心概念</h1>
  <p class="lead">先把这几个概念理顺，再看 API 参考会轻松很多：Profile、Registry、Policy / Grant、Scope、诊断与结果模型。</p>

  <h2 id="pipeline">执行流水线</h2>
  <p>引擎按固定顺序推进，任何一段失败都会短路并产出结构化诊断，不抛异常：</p>
  <CodeBlock
    title="pipeline"
    lang="text"
    :code="`源码 → lex（词法）→ parse（语法，AST）→ analyze（语义 / 类型 / 安全 / 纯度）→ 产物信封 → createContext → evaluate`"
  />
  <ul>
    <li><strong>编译面</strong>：<code>parse</code> / <code>compile</code> / <code>validate</code> / <code>analyze</code>，失败返回 <code>Diagnostic[]</code>。</li>
    <li><strong>执行面</strong>：<code>evaluateSync</code> / <code>evaluateAsync</code>，失败返回 <code>Result</code> 的 <code>err</code> 分支（<code>ExpressionError</code>）。</li>
    <li><strong>配置面</strong>：<code>createExpressionEngine</code> 装配期校验失败抛 <code>EngineConfigError</code>，这是唯一允许抛异常的公共入口。</li>
  </ul>

  <h2 id="profile">Profile（执行档位）</h2>
  <p>
    每个表达式必须绑定一个 Profile。它同时决定三件事：<strong>取哪一列限额基线</strong>、<strong>函数与语法构造的准入</strong>、
    <strong>异步额度是否为 0</strong>。Profile 是安全边界的一部分，编译与执行时都会校验。
  </p>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Profile</th><th>用途</th><th>timeoutMs</th><th>maxSteps</th><th>maxFunctionCalls</th><th>maxCallbackInvocations</th><th>maxArrayLength</th><th>maxAsyncTasks</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in profileRows" :key="r.name">
          <td><code>{{ r.name }}</code></td>
          <td>{{ profileNotes[r.name] ?? '' }}</td>
          <td>{{ r.timeoutMs }}</td>
          <td>{{ r.maxSteps }}</td>
          <td>{{ r.maxFunctionCalls }}</td>
          <td>{{ r.maxCallbackInvocations }}</td>
          <td>{{ r.maxArrayLength }}</td>
          <td>{{ r.asyncTasks }}</td>
        </tr>
      </tbody>
    </table>
  </div>
  <p class="small muted">限额基线来自 <code>PROFILE_BASELINES</code>，只允许收紧不允许放宽：<code>limits</code> 传入超过基线会在装配期抛 <code>EngineConfigError</code>。</p>

  <h2 id="registry">Registry（函数注册表）</h2>
  <p>
    函数只能通过 <code>createRegistryBuilder()</code> 注册，构建成<strong>不可变快照</strong>后注入引擎；引擎不暴露可写 registry，
    运行期无法原地修改函数定义。标准函数由 <code>registerStandardFunctions()</code> 注册，租户自定义函数用同一个 Builder 追加。
  </p>
  <CodeBlock :code="customFn" title="custom-function.ts" />

  <h2 id="policy">Policy 与 Grant（策略与授权）</h2>
  <p>
    <strong>Policy</strong> 是平台侧静态上界（装配期冻结），<strong>Grant</strong> 是单次执行的主体授权快照（每次执行传入）。
    判定遵循 fail-closed：未声明即拒绝，缺字段不补默认全权对象。
  </p>
  <CodeBlock :code="policyGrant" title="policy-and-grant.ts" />
  <div class="table-wrap">
    <table>
      <thead><tr><th>字段</th><th>作用</th></tr></thead>
      <tbody>
        <tr><td><code>allowedNamespaces</code></td><td>允许读取的命名空间根名，缺省空集 = 全拒</td></tr>
        <tr><td><code>allowedFunctions</code></td><td>允许调用的函数名（扁平名，非命名空间成员）</td></tr>
        <tr><td><code>allowedProperties</code></td><td>字段级路径规则：<code>pathPattern</code> 支持 <code>*</code> / <code>**</code> / <code>[n]</code> / <code>[*]</code></td></tr>
        <tr><td><code>capabilities</code></td><td>能力标签（<code>read:&lt;namespace&gt;</code>）；带 <code>requiredCapabilities</code> 的函数按包含关系判定</td></tr>
        <tr><td><code>maxExecutionTime</code></td><td>与 <code>limits.timeoutMs</code> 取最小值生效</td></tr>
      </tbody>
    </table>
  </div>

  <h2 id="scope">Scope（数据源）</h2>
  <p>Scope 是只读数据视图，有两种构造方式：</p>
  <div class="two-col">
    <div>
      <h4>snapshotProvider：整份快照</h4>
      <CodeBlock :code="scopeSnapshot" title="snapshot.ts" compact />
    </div>
    <div>
      <h4>lazyProvider：路径级拉取</h4>
      <CodeBlock :code="scopeLazy" title="lazy.ts" compact />
    </div>
  </div>
  <p>
    读取结果是四态：<code>ok</code>（命中）、<code>missing</code>（路径不存在，求值为 <code>undefined</code>）、
    <code>denied</code>（策略拒绝，报 <code>ACCESS_DENIED</code>）。missing 与 denied 不可折叠。
  </p>

  <h2 id="result">诊断与结果模型</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th></th><th>Diagnostic</th><th>ExpressionError</th></tr></thead>
      <tbody>
        <tr><td>出现位置</td><td>编译期：<code>parse</code> / <code>compile</code> / <code>validate</code> / <code>analyze</code></td><td>执行期：<code>evaluateSync</code> / <code>evaluateAsync</code> 的 <code>err</code> 分支</td></tr>
        <tr><td>严重级</td><td><code>error</code> / <code>warning</code> / <code>hint</code>；<code>success</code> 等价于“无 error 级项”</td><td>一律失败</td></tr>
        <tr><td>阶段 <code>phase</code></td><td><code>lex</code> / <code>parse</code> / <code>semantic</code> / <code>type</code> / <code>security</code> / <code>artifact</code></td><td><code>PipelinePhase</code>（含 <code>execute</code> / <code>function</code>）</td></tr>
        <tr><td>定位</td><td><code>span</code>（UTF-16 偏移 + 行列）</td><td><code>span</code>、<code>details</code>、<code>expressionId</code> / <code>executionId</code> / <code>traceId</code></td></tr>
      </tbody>
    </table>
  </div>
  <CodeBlock :code="resultHandling" title="handle-result.ts" />

  <h2 id="binding">产物绑定八项</h2>
  <p>每次编译产物都会写入以下八项，执行前逐项复校，任何一项不符即 <code>VERSION_MISMATCH</code> 或 <code>PROFILE_MISMATCH</code>：</p>
  <div class="table-wrap">
    <table>
      <thead><tr><th>字段</th><th>含义</th></tr></thead>
      <tbody>
        <tr v-for="[k, v] in bindingFields" :key="k"><td><code>{{ k }}</code></td><td>{{ v }}</td></tr>
      </tbody>
    </table>
  </div>
</template>
