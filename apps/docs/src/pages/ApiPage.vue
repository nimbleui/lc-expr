<script setup lang="ts">
import CodeBlock from '../components/CodeBlock.vue';

interface ParamRow {
  name: string;
  type: string;
  desc: string;
}

interface ApiSection {
  id: string;
  group: string;
  name: string;
  signature: string;
  summary: string;
  params?: ParamRow[];
  returns?: string;
  example: string;
  exampleTitle?: string;
  notes?: string[];
}

const sections: ApiSection[] = [
  {
    id: 'create-engine',
    group: '引擎',
    name: 'createExpressionEngine',
    signature: 'createExpressionEngine(options: EngineOptions): ExpressionEngine',
    summary: '创建引擎实例。装配期一次性校验 registry 快照、策略、限额基线与 scope 形状；校验失败抛 EngineConfigError，这是唯一允许抛异常的公共入口。',
    params: [
      { name: 'languageVersion', type: 'string', desc: 'DSL 语言版本，当前为 "1.0"；进入产物绑定与执行前复校' },
      { name: 'registry', type: 'FunctionRegistrySnapshot', desc: '函数注册表不可变快照（registerStandardFunctions().buildSnapshot() 或 Builder 构建）' },
      { name: 'policy', type: 'SecurityPolicy | SecurityPolicySnapshot', desc: '平台侧安全策略；tenantId 与 policyVersion 必填，无“关闭安全”开关' },
      { name: 'scope', type: 'ScopeProvider', desc: '可选。上下文数据源（snapshotProvider / lazyProvider），也可在 createContext 时传入' },
      { name: 'limits', type: 'Partial<ExecutionLimits>', desc: '可选。只允许在 Profile 基线上收紧，超基线抛 EngineConfigError(limits-relaxed)' },
      { name: 'maxCacheEntries', type: 'number', desc: '可选。编译 + 结果共享 LRU 上限，超基线或非正整数被拒' },
    ],
    returns: 'ExpressionEngine：包含 parse / compile / validate / analyze / loadArtifact / createContext / evaluateSync / evaluateAsync / stats / dispose。',
    example: `const engine = createExpressionEngine({
  languageVersion: '1.0',
  registry,                                  // 必填
  policy: {
    tenantId: 't-42',
    policyVersion: '2026-12-16.1',
    userId: 'svc-render',
    permissions: ['expression:eval'],
    allowedNamespaces: ['page', 'form', 'env'],
    allowedFunctions: ['filter', 'map', 'formatNumber', 'isEmpty'],
    allowedProperties: [
      { namespace: 'page', pathPattern: 'user.*', access: 'read' },
      { namespace: 'page', pathPattern: 'rows[*].age', access: 'read' },
      { namespace: 'page', pathPattern: 'rows[*].name', access: 'read' },
    ],
    maxExecutionTime: 50,
  },
  scope,                                     // 可选：也可在执行时传入
  limits: { timeoutMs: 10 },                 // 收紧，合法；写 50 会抛 EngineConfigError
});`,
    notes: [
      'registry 必须是快照：传入普通对象或数组会抛 EngineConfigError(registry-not-snapshot)。',
      'limits 只允许收紧：pure-sync 基线 timeoutMs 为 10，写 50 会在构造期被拒。',
      '引擎创建后函数注册表不可变；变更函数需重新构建快照并创建新引擎。',
    ],
  },
  {
    id: 'compile',
    group: '引擎',
    name: 'engine.compile',
    signature: 'engine.compile(source: string, options: CompileOptions): CompileResult',
    summary: '完整编译：lex → parse → analyze → 产物信封装配。失败不抛异常，返回诊断数组；success 等价于“诊断里没有 error 级项”。',
    params: [
      { name: 'source', type: 'string', desc: '表达式源码；超过 maxSourceLength 时在词法前短路，只回 SEM_SOURCE_TOO_LARGE' },
      { name: 'options.profile', type: 'ExpressionProfile', desc: '必填：pure-sync / condition / template / transform / validator / async-read' },
      { name: 'options.expectedType', type: 'TypeRef', desc: '可选：期望结果类型，与 Profile 自带约束叠加，不符报 TYPE_MISMATCH' },
      { name: 'options.expressionId', type: 'string', desc: '可选：产物标识；落库或需要提交闸门取代旧执行时必须显式传入' },
      { name: 'options.schemaVersion', type: 'string', desc: '可选：上下文 Schema 版本，进入产物绑定' },
    ],
    returns: 'CompileResult：{ success, artifact: CompiledExpression | null, diagnostics: Diagnostic[], cacheHit }',
    example: `const compiled = engine.compile(
  'page.user.age >= 18 && page.user.enabled',
  {
    profile: 'pure-sync',
    expectedType: { kind: 'primitive', name: 'boolean' },
    expressionId: 'expr-user-adult',
    schemaVersion: 'page-2026-12-16',
  },
);

if (!compiled.success) {
  for (const d of compiled.diagnostics) {
    console.error(\`\${d.code}@\${d.span?.start.offset} [\${d.phase}] \${d.message}\`);
  }
} else {
  console.log(compiled.artifact.expressionId, compiled.artifact.inferredType, compiled.artifact.pure);
}`,
    notes: [
      '失败时 artifact 为 null，不存在“半个产物”。',
      'warning / hint 不阻断：诊断数组非空但全是 warning 时 success 仍为 true，必须按 severity 判。',
      '同一引擎实例内对相同源码 + 选项重复编译会命中缓存，cacheHit 取 "parse" / "compile" / "result" / "none"。',
    ],
  },
  {
    id: 'parse',
    group: '引擎',
    name: 'engine.parse',
    signature: 'engine.parse(source: string): ParseResult',
    summary: '只做词法 + 语法，不碰 Registry / Scope / 策略，适合编辑器输入中的快速解析。',
    params: [{ name: 'source', type: 'string', desc: '表达式源码' }],
    returns: 'ParseResult：{ ast: ExpressionNode | null, diagnostics: Diagnostic[] }。出现 error 级诊断时 ast 为 null。',
    example: `const { ast, diagnostics } = engine.parse('page.rows |> filter(r => r.age >= 18)');

if (ast) {
  console.log(countNodes(ast), astDepth(ast), childrenOf(ast).length);
} else {
  console.log(diagnostics.map((d) => \`\${d.code} @ \${d.span?.start.line}:\${d.span?.start.column}\`));
}`,
    notes: ['parse 永不抛异常，问题全部以诊断返回。', 'Profile 固定按 pure-sync 取上限，解析面与能力无关。'],
  },
  {
    id: 'validate',
    group: '引擎',
    name: 'engine.validate',
    signature: 'engine.validate(source: string, options: ValidateOptions): readonly Diagnostic[]',
    summary: '只返回诊断、不产出产物，适合表单保存前校验与编辑器标红。options.stage 可选 "parse" 只走到语法层。',
    params: [
      { name: 'source', type: 'string', desc: '表达式源码' },
      { name: 'options', type: 'ValidateOptions', desc: '与 CompileOptions 同形，额外支持 stage?: "parse" | "compile" | "full"' },
    ],
    returns: 'readonly Diagnostic[]：与 compile 同源的全量诊断',
    example: `const diagnostics = engine.validate('page.user.age >= 18', {
  profile: 'condition',
  stage: 'full',
});

const hasError = diagnostics.some((d) => d.severity === 'error');
console.log(hasError ? '校验未通过' : '校验通过');`,
  },
  {
    id: 'analyze',
    group: '引擎',
    name: 'engine.analyze',
    signature: 'engine.analyze(source: string, options: CompileOptions): ExpressionAnalysis',
    summary: '与 compile 共享同一条流水线，但不产生产物信封：只要依赖、类型、纯度与成本这类静态结论时使用。',
    params: [
      { name: 'source', type: 'string', desc: '表达式源码' },
      { name: 'options', type: 'CompileOptions', desc: '与 compile 相同' },
    ],
    returns: 'ExpressionAnalysis：{ dependencies, namespaces, requiredCapabilities, inferredType, pure, purityReasons, estimatedCost, diagnostics }',
    example: `const analysis = engine.analyze('page.rows |> filter(r => r.age >= 18) |> map(r => r.name)', {
  profile: 'transform',
});

console.log(analysis.inferredType);
console.log(analysis.namespaces);          // ['page']
console.log(analysis.dependencies);        // 依赖路径列表，可用于预取与失效订阅
console.log(analysis.pure, analysis.estimatedCost);`,
    notes: ['失败时返回保守空结论（空集 + unknown + pure=false）并带完整诊断，必须按 diagnostics 判成败。'],
  },
  {
    id: 'create-context',
    group: '引擎',
    name: 'engine.createContext',
    signature: 'engine.createContext(input: CreateContextInput): Result<ExecutionContext>',
    summary: '执行上下文的唯一构造入口。缺字段直接 CONTEXT_INVALID，不补默认值（fail-closed）。',
    params: [
      { name: 'profile', type: 'ExpressionProfile', desc: '本次执行档位，必须与产物 profile、grant.profile 一致' },
      { name: 'grant', type: 'CapabilityGrant', desc: '主体级授权快照：tenantId / profile / namespaces / functions / propertyRules / policyVersion 等' },
      { name: 'scope', type: 'ScopeProvider | ScopeSnapshot', desc: '上下文数据源' },
      { name: 'expression', type: 'CompiledExpression', desc: 'compile 或 loadArtifact 产出的产物' },
      { name: 'traceId', type: 'string', desc: '一次交互 / 事件链的关联键，由宿主生成' },
      { name: 'tenantId', type: 'string', desc: '本次执行所属租户，必须等于策略租户' },
      { name: 'signal', type: 'AbortSignal', desc: '可选：取消信号' },
      { name: 'tracker', type: 'DependencyTracker', desc: '可选：依赖追踪器，缺省新建' },
    ],
    returns: 'Result<ExecutionContext>：成功为带 capability 视图、预算账本、ReadMemo 与引擎级 AsyncRuntime 的上下文',
    example: `const ctxResult = engine.createContext({
  profile: 'pure-sync',
  grant: {
    subjectId: 'u-1',
    tenantId: 't-42',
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
  tenantId: 't-42',
});

if (!ctxResult.ok) {
  console.error(ctxResult.error.code, ctxResult.error.details); // 例如 CONTEXT_INVALID
}`,
  },
  {
    id: 'evaluate-sync',
    group: '引擎',
    name: 'engine.evaluateSync',
    signature: 'engine.evaluateSync(expr: CompiledExpression, ctx: ExecutionContext): Result<ExpressionValue>',
    summary: '同步求值。先复校产物绑定（profile / 版本 / 三枚指纹），再按预算与授权执行；同步档遇到 Promise 或 await 报 ASYNC_NOT_ALLOWED。',
    params: [
      { name: 'expr', type: 'CompiledExpression', desc: '编译产物' },
      { name: 'ctx', type: 'ExecutionContext', desc: 'createContext 的返回值' },
    ],
    returns: 'Result<ExpressionValue>：ok 分支为值，err 分支为 ExpressionError（code / phase / message / details / span）',
    example: `const outcome = engine.evaluateSync(compiled.artifact!, ctxResult.value);

if (outcome.ok) {
  console.log(outcome.value);              // true
  console.log(ctxResult.value.budget.snapshot()); // { steps, functionCalls, elapsedMs, ... }
} else {
  console.error(outcome.error.code, outcome.error.message, outcome.error.span);
}`,
    notes: ['执行失败一律走 Result，不抛异常。', '统计从 ctx.budget.snapshot() 读取，与 Trace / 审计同源。'],
  },
  {
    id: 'evaluate-async',
    group: '引擎',
    name: 'engine.evaluateAsync',
    signature: 'engine.evaluateAsync(expr: CompiledExpression, ctx: ExecutionContext): Promise<Result<ExpressionValue>>',
    summary: '异步求值，仅 async-read Profile 可用。用于受控异步读取函数与 await 表达式。',
    params: [
      { name: 'expr', type: 'CompiledExpression', desc: '编译产物（profile 必须为 async-read）' },
      { name: 'ctx', type: 'ExecutionContext', desc: 'createContext 的返回值' },
    ],
    returns: 'Promise<Result<ExpressionValue>>',
    example: `// readUser 需在注册表中声明 async: true 且 allowedProfiles: ['async-read']
const compiled = engine.compile('await readUser(page.userId)', { profile: 'async-read' });
if (compiled.success) {
  const outcome = await engine.evaluateAsync(compiled.artifact!, ctxResult.value);
  if (outcome.ok) console.log(outcome.value);
}`,
    notes: ['同步档（pure-sync / condition / template / transform / validator）的异步额度恒为 0，调用异步函数报 ASYNC_NOT_ALLOWED。'],
  },
  {
    id: 'load-artifact',
    group: '引擎',
    name: 'engine.loadArtifact',
    signature: 'engine.loadArtifact(input: unknown): Result<CompiledExpression>',
    summary: '从持久化或外部传入的产物信封恢复可执行对象。加载期不复用编译期的信任，必须重跑形状、kind 白名单、深度/节点数、版本与指纹、源码一致性等九项重校验。',
    params: [{ name: 'input', type: 'unknown', desc: 'JSON 反序列化得到的未知对象（不接受“调用方保证形状”的假设）' }],
    returns: 'Result<CompiledExpression>：失败为 ARTIFACT_INVALID 或 VERSION_MISMATCH（phase 为 "artifact"）',
    example: `// 落库：只存可序列化的产物信封
const envelope = compiled.artifact!;
const json = JSON.stringify(envelope);

// 读取：必须过 loadArtifact，不能直接强转
const loaded = engine.loadArtifact(JSON.parse(json));
if (loaded.ok) {
  console.log(loaded.value.expressionId);
} else {
  console.error(loaded.error.code, loaded.error.details);
}`,
  },
  {
    id: 'stats-dispose',
    group: '引擎',
    name: 'engine.stats / dispose',
    signature: 'engine.stats(): EngineStats\ndispose(): void',
    summary: 'stats 返回引擎级累计统计（编译/执行次数、缓存命中、拒绝计数等）；dispose 释放缓存与异步运行时，之后调用方法返回 ENGINE_DISPOSED。',
    example: `console.log(engine.stats());
// { compileTotal, compileRejected, evaluateTotal, cacheHits, ... }

engine.dispose();   // 幂等；释放 LRU 缓存与 AsyncRuntime`,
  },
  {
    id: 'register-standard',
    group: '函数注册',
    name: 'registerStandardFunctions',
    signature: 'registerStandardFunctions(): FunctionRegistryBuilder',
    summary: '从标准函数清单 functions.manifest.json 构建注册表 Builder，随后 .buildSnapshot() 冻结成不可变快照。',
    returns: 'FunctionRegistryBuilder：可继续 register 自定义函数，再 buildSnapshot()',
    example: `import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
console.log(registry.definitions.length); // 36

// 追加租户函数后再冻结
const extended = registerStandardFunctions().extend(customBuilder).buildSnapshot();`,
    notes: ['清单是标准库的唯一权威；清单缺项或与实现不一致会在构建期直接抛错。'],
  },
  {
    id: 'registry-builder',
    group: '函数注册',
    name: 'createRegistryBuilder',
    signature: 'createRegistryBuilder(): FunctionRegistryBuilder',
    summary: '新建函数注册 Builder。没有全局可变 Registry：每次注册都通过 Builder，构建出的快照不可变。',
    example: `import { createRegistryBuilder } from '@lowcode-expr/core';

const builder = createRegistryBuilder();
const res = builder.register({
  name: 'double',
  version: '1.0.0',
  description: '返回两倍数值',
  category: 'math',
  params: [{ name: 'n', type: { kind: 'primitive', name: 'number' }, required: true }],
  returns: { kind: 'primitive', name: 'number' },
  pure: true,
  async: false,
  trust: 'builtin',
  allowedProfiles: ['pure-sync', 'transform'],
  requiredCapabilities: [],
  cost: 1,
  execute: ([n]) => (n as number) * 2,
});
if (res.ok) {
  const registry = builder.buildSnapshot();
}`,
    notes: [
      '声明 higherOrder 的函数必须提供 executeHigherOrder 且不得提供 execute，反之亦然。',
      '高阶函数只允许 Core 内置原语（trust: builtin）声明，platform / isolated-extension 声明会被拒绝。',
    ],
  },
  {
    id: 'snapshot-provider',
    group: '数据源',
    name: 'snapshotProvider',
    signature: 'snapshotProvider(snapshot: ScopeSnapshot, limits?: ExecutionLimits): ScopeProvider',
    summary: '把整份只读数据快照包装成 ScopeProvider。写入前会按值模型规范化并冻结，非法子树整体拒绝。',
    params: [
      { name: 'snapshot.values', type: 'Record<string, unknown>', desc: '按命名空间组织的值，如 { page: {...}, form: {...}, env: {...} }' },
      { name: 'snapshot.versions', type: 'Record<string, number>', desc: '命名空间级版本号，缺键等价于 0' },
      { name: 'limits', type: 'ExecutionLimits', desc: '可选：规范化时使用的限额（缺省按最宽 Profile 基线）' },
    ],
    returns: 'ScopeProvider：namespaces() / read(ns, path) / version(ns)',
    example: `const scope = snapshotProvider({
  values: { page: { user: { age: 20 } }, form: {}, env: {} },
  versions: { page: 1, form: 1, env: 1 },
});`,
  },
  {
    id: 'lazy-provider',
    group: '数据源',
    name: 'lazyProvider',
    signature: 'lazyProvider(opts: LazyProviderOptions): ScopeProvider',
    summary: '路径级拉取数据源：宿主对象只存在于闭包内，表达式每次读取都经 read(namespace, path) 回调按需取数。',
    params: [
      { name: 'namespaces', type: 'readonly string[]', desc: '装配期冻结的命名空间清单，运行期不可增删' },
      { name: 'read', type: '(ns, path) => ProviderRead', desc: '返回 { status: "ok", value } | { status: "missing" } | { status: "denied" }' },
      { name: 'version', type: '(ns, path) => number | undefined', desc: '可选：命名空间/路径级版本，用于失效与缓存' },
      { name: 'schema', type: '(ns) => TypeRef | undefined', desc: '可选：命名空间 Schema，供类型推导使用' },
    ],
    returns: 'ScopeProvider',
    example: `const scope = lazyProvider({
  namespaces: ['page', 'form', 'env'],
  read: (ns, path) => pageStore.readPath(ns, path),
  version: (ns) => pageStore.versionOf(ns),
});`,
  },
  {
    id: 'result-helpers',
    group: '结果与工具',
    name: 'ok / err',
    signature: 'ok<T>(value: T): Result<T>\nerr(error: ExpressionError): Result<never>',
    summary: 'Result 判别联合的两个构造器，用于宿主侧封装自己的执行结果或测试断言。',
    example: `import { ok, err, makeError } from '@lowcode-expr/core';

const good = ok(42);                       // { ok: true, value: 42 }
const bad = err(makeError('ACCESS_DENIED', 'execute', 'path denied'));

if (!bad.ok) console.log(bad.error.code);  // 'ACCESS_DENIED'`,
  },
  {
    id: 'ast-tools',
    group: '结果与工具',
    name: 'AST 工具函数',
    signature: 'childrenOf(node): ExpressionNode[]\ncountNodes(node): number\nastDepth(node): number\npreorder(node): ExpressionNode[]\nparseNode(raw: unknown): Result<ExpressionNode>\nserializeAst(node): unknown',
    summary: '遍历、计数与序列化 AST；parseNode 用于加载外部 AST 时做形状校验（未知 kind、缺字段、多余键一律拒绝）。',
    example: `import { childrenOf, countNodes, astDepth, preorder, parseNode, serializeAst } from '@lowcode-expr/core';

const ast = engine.parse('page.rows |> filter(r => r.age >= 18)').ast!;
console.log(countNodes(ast), astDepth(ast));
console.log(childrenOf(ast).map((n) => n.kind));
console.log(preorder(ast).length);

const restored = parseNode(JSON.parse(JSON.stringify(serializeAst(ast))));
if (restored.ok) console.log(restored.value.kind);`,
  },
  {
    id: 'cache-keys',
    group: '结果与工具',
    name: '缓存键与 LRU',
    signature: 'parseCacheKey(sourceHash, languageVersion, compilerVersion, profile): string\ncompileCacheKey(parts: CompileKeyParts): string\nresultCacheKey(compileKey, tenantId, depVersions, pure, authFingerprint): string\ncreateLruCache<V>(maxEntries: number): LruCache<V>',
    summary: '三类缓存键构造器与 LRU 载体，供平台侧调度器复用同一套键口径，保证编译/结果缓存与产物绑定一致。',
    example: `import { parseCacheKey, compileCacheKey, resultCacheKey, createLruCache } from '@lowcode-expr/core';

const pKey = parseCacheKey(artifact.sourceHash, '1.0', COMPILER_VERSION, 'transform');
const cKey = compileCacheKey({
  sourceHash: artifact.sourceHash,
  languageVersion: '1.0',
  compilerVersion: COMPILER_VERSION,
  runtimeVersion: RUNTIME_VERSION,
  profile: 'transform',
  registryFingerprint: artifact.registryFingerprint,
  policyFingerprint: artifact.policyFingerprint,
  contextFingerprint: artifact.contextFingerprint,
  expectedType: artifact.expectedType,
});
const cache = createLruCache<CompiledExpression>(256);`,
  },
  {
    id: 'safe-key',
    group: '结果与工具',
    name: 'assertSafeKey / isDangerousKey',
    signature: 'isDangerousKey(name: string): boolean\nassertSafeKey(name: string, opts: AssertSafeKeyOpts): void',
    summary: '危险键名校验（__proto__ / constructor / prototype 及其同形变体）。对象字面量静态键在编译期过此检查，计算键在运行期二次校验。',
    example: `import { isDangerousKey, assertSafeKey } from '@lowcode-expr/core';

isDangerousKey('__proto__'); // true
// 编译期与运行期分别传 callSite 与对应上下文
assertSafeKey('__proto__', { callSite: 'compiler' }); // 抛 SafeKeyViolation`,
  },
];

const groups = [...new Set(sections.map((s) => s.group))];
</script>

<template>
  <h1>API 参考</h1>
  <p class="lead">
    <code>@lowcode-expr/core</code> 公共 API 逐项说明：签名、参数、返回值、可运行示例与注意事项。
    所有示例都假定已按“快速开始”完成 registry / policy / scope / engine 的装配。
  </p>

  <div v-for="g in groups" :key="g">
    <h2 :id="`group-${g}`">{{ g }}</h2>
    <div v-for="s in sections.filter((x) => x.group === g)" :id="s.id" :key="s.id" class="api-item anchor">
      <h3><code class="mono">{{ s.name }}</code></h3>
      <div class="api-sig">{{ s.signature }}</div>
      <p>{{ s.summary }}</p>

      <div v-if="s.params?.length" class="table-wrap">
        <table>
          <thead><tr><th>参数</th><th>类型</th><th>说明</th></tr></thead>
          <tbody>
            <tr v-for="p in s.params" :key="p.name">
              <td><code>{{ p.name }}</code></td>
              <td><code>{{ p.type }}</code></td>
              <td>{{ p.desc }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="s.returns"><strong>返回：</strong><code>{{ s.returns }}</code></p>

      <CodeBlock :code="s.example" :title="s.exampleTitle || `${s.name}.ts`" />

      <ul v-if="s.notes?.length">
        <li v-for="(n, i) in s.notes" :key="i">{{ n }}</li>
      </ul>
    </div>
  </div>

  <div class="callout">
    需要查某个错误码的含义与出现阶段？去 <a href="#/errors">错误码</a> 页；想直接试表达式，去
    <a href="#/playground">表达式实验台</a>。
  </div>
</template>
