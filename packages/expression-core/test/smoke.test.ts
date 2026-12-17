/**
 * 端到端冒烟测试：装配 → 编译 → 上下文 → 执行（§16 规范形态的最小可运行子集）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExpressionEngine, snapshotProvider, serializeAst,
} from '@lowcode-expr/core';
import type { CapabilityGrant, ExpressionValue, Result } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();

const policy = {
  tenantId: 't-1',
  policyVersion: '2026-12-14.1',
  userId: 'svc-test',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map(d => d.name),
  allowedProperties: [
    { namespace: 'page', pathPattern: 'user.**', access: 'read' as const },
    { namespace: 'page', pathPattern: 'rows', access: 'read' as const },
    { namespace: 'page', pathPattern: 'rows.**', access: 'read' as const },
    { namespace: 'page', pathPattern: '**', access: 'read' as const },
    { namespace: 'form', pathPattern: '**', access: 'read' as const },
    { namespace: 'env', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 50,
};

const grant: CapabilityGrant = {
  subjectId: 's-1',
  tenantId: 't-1',
  profile: 'transform',
  namespaces: ['page', 'form', 'env'],
  functions: registry.definitions.map(d => d.name),
  capabilities: [],
  propertyRules: policy.allowedProperties,
  policyVersion: policy.policyVersion,
};

function makeScope(data: Record<string, unknown> = { page: pageData }) {
  return snapshotProvider({
    values: { page: {}, form: {}, env: {}, ...data },
    versions: { page: 1, form: 1, env: 1 },
  });
}

function makeEngine(scope = makeScope()) {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
}

const pageData = {
  user: { age: 20, enabled: true, name: 'Tom' },
  rows: [
    { age: 17, name: 'a' },
    { age: 20, name: 'b' },
    { age: 30, name: 'c' },
  ],
  price: 10,
  quantity: 3,
};

function run(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' = 'transform', data: Record<string, unknown> = { page: pageData }): Result<ExpressionValue> {
  const scope = makeScope(data);
  const engine = makeEngine(scope);
  const compiled = engine.compile(source, { profile });
  if (!compiled.success) {
    return { ok: false, error: { code: compiled.diagnostics[0].code, message: compiled.diagnostics[0].message, phase: 'execute', retryable: false } };
  }
  const ctx = engine.createContext({
    profile,
    grant: { ...grant, profile },
    scope,
    expression: compiled.artifact!,
    traceId: 'trace-1',
    tenantId: 't-1',
  });
  if (!ctx.ok) return ctx;
  return engine.evaluateSync(compiled.artifact!, ctx.value);
}

function compileDiags(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' = 'transform') {
  const engine = makeEngine();
  return engine.compile(source, { profile }).diagnostics;
}

test('成员比较与短路（§16.2 形态）', () => {
  const r = run('page.user.age >= 18 && page.user.enabled', 'pure-sync');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, true);
});

test('算术与模板', () => {
  const r = run('page.price * page.quantity');
  assert.equal(r.ok && r.value, 30);
  const t = run('`你好，${page.user.name}`', 'template');
  assert.equal(t.ok && t.value, '你好，Tom');
});

test('管道 + 高阶原语（§16.5 形态）', () => {
  const r = run('page.rows |> filter(r => r.age >= 18) |> map(r => r.name)');
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.value, ['b', 'c']);
});

test('reduce / sortBy / groupBy / countIf', () => {
  const sum = run('reduce(page.rows, (acc, r) => acc + r.age, 0)');
  assert.equal(sum.ok && sum.value, 67);
  const sorted = run('map(sortBy(page.rows, r => r.age), r => r.name)');
  assert.equal(sorted.ok && JSON.stringify(sorted.value), JSON.stringify(['a', 'b', 'c']));
  const grouped = run('keys(groupBy(page.rows, r => r.age >= 18 ? \'adult\' : \'minor\'))');
  assert.equal(grouped.ok && JSON.stringify(grouped.value), JSON.stringify(['minor', 'adult']));
  const n = run('countIf(page.rows, r => r.age >= 18)');
  assert.equal(n.ok && n.value, 2);
});

test('可选链与空值合并（A.5）', () => {
  const r = run('page.missing?.deep?.name ?? \'匿名\'');
  assert.equal(r.ok && r.value, '匿名');
});

test('编译期拒绝：未注册命名空间 / 除零 / 管道非法阶段', () => {
  assert.equal(compileDiags('flow.status')[0].code, 'SEM_UNKNOWN_NAMESPACE');
  assert.equal(compileDiags('1 / 0')[0].code, 'DIVISION_BY_ZERO');
  assert.equal(compileDiags('page.rows |> 42')[0].code, 'PIPE_STAGE_INVALID');
  assert.equal(compileDiags('page.rows |> r => r.age')[0].code, 'PIPE_STAGE_INVALID');
});

test('运行期拒绝：字符串 + 数字（A.3 刻意偏离 JS）', () => {
  const r = run('page.user.name + 1');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'TYPE_OPERATOR_ERROR');
});

test('相等语义（A.2）', () => {
  const a = run('1 == \'1\'');
  assert.equal(a.ok, true);
  if (a.ok) assert.equal(a.value, false);
  const b = run('null == undefined');
  assert.equal(b.ok, true);
  if (b.ok) assert.equal(b.value, true);
  const c = run('null === undefined');
  assert.equal(c.ok, true);
  if (c.ok) assert.equal(c.value, false);
});

test('对象字面量与原型链污染拒绝（§7.2.3）', () => {
  const ok = run('{ a: 1, b: page.user.age }');
  assert.equal(ok.ok && JSON.stringify(ok.value), JSON.stringify({ a: 1, b: 20 }));
  const bad = compileDiags('{ __proto__: 1 }');
  assert.equal(bad[0].code, 'UNSAFE_PROPERTY');
  const computed = run('{ [\'__pro\' + \'to__\']: 1 }');
  assert.equal(computed.ok, false);
  if (!computed.ok) assert.equal(computed.error.code, 'UNSAFE_PROPERTY');
});

test('condition Profile 非布尔结果拒绝（A.1，无 Schema 时运行期兜底）', () => {
  const r = run('page.user.age', 'condition');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'TYPE_MISMATCH');
});

test('步数预算 N+1 拒绝（T2-EXEC-01 口径）', () => {
  const scope = makeScope();
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry, policy, scope,
    limits: { maxSteps: 3 },
  });
  const compiled = engine.compile('1 + 2 + 3', { profile: 'pure-sync' });
  assert.equal(compiled.success, true);
  const ctx = engine.createContext({
    profile: 'pure-sync', grant: { ...grant, profile: 'pure-sync' },
    scope,
    expression: compiled.artifact!, traceId: 't', tenantId: 't-1',
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(compiled.artifact!, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'EXECUTION_LIMIT');
});

test('产物往返：serialize → loadArtifact → evaluate（T1-ROUND-01）', () => {
  const scope = makeScope();
  const engine = makeEngine(scope);
  const compiled = engine.compile('page.user.age >= 18 ? \'成年\' : \'未成年\'', { profile: 'transform' });
  assert.equal(compiled.success, true);
  if (!compiled.artifact) return;
  const envelope = { ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) };
  const json = JSON.parse(JSON.stringify(envelope));
  const loaded = engine.loadArtifact(json);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const ctx = engine.createContext({
    profile: 'transform', grant,
    scope,
    expression: loaded.value, traceId: 't', tenantId: 't-1',
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(loaded.value, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, '成年');
});

test('外部 AST 形状拒绝（T2-AST-02：裸 Identifier 阶段）', () => {
  const engine = makeEngine();
  const compiled = engine.compile('page.rows |> map(r => r.name)', { profile: 'transform' });
  assert.equal(compiled.success, true);
  if (!compiled.artifact) return;
  const envelope = { ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) } as Record<string, unknown>;
  const ast = envelope.ast as { stages: unknown[] };
  // 把阶段篡改为裸 Identifier（F-76 形态在加载路径复活）
  ast.stages[0] = { kind: 'Identifier', id: 'x1', span: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } }, name: 'map' };
  const loaded = engine.loadArtifact(JSON.parse(JSON.stringify(envelope)));
  assert.equal(loaded.ok, false);
  if (!loaded.ok) {
    assert.equal(loaded.error.code, 'ARTIFACT_INVALID');
    assert.equal(loaded.error.details?.field, 'stages');
  }
});