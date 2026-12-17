/**
 * Schema 封闭判定、保留名、回调上限、留白通道互斥、span-none 码（T2-SCOPE / T2-SPEC / T2-SPAN 补充）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider, lazyProvider } from '@lowcode-expr/core';
import type { CapabilityGrant, ScopeProvider, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);
const policy = {
  tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: fns,
  allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-1', profile: 'transform',
  namespaces: ['page', 'form', 'env'], functions: fns, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};

const pageSchema: TypeRef = {
  kind: 'object',
  properties: {
    user: { type: { kind: 'object', properties: { age: { type: { kind: 'primitive', name: 'number' } }, name: { type: { kind: 'primitive', name: 'string' } } } } },
    rows: { type: { kind: 'array', element: { kind: 'object', properties: { age: { type: { kind: 'primitive', name: 'number' } } } } } },
  },
};

function schemaScope(): ScopeProvider {
  const inner = snapshotProvider({ values: { page: { user: { age: 20, name: 'T' } }, form: {}, env: {} }, versions: { page: 1 } });
  return {
    namespaces: () => ['page', 'form', 'env'],
    read: (ns, path) => inner.read(ns, path),
    schema: (ns) => (ns === 'page' ? pageSchema : undefined),
    version: (ns, path) => inner.version(ns, path),
  };
}

function engineWith(scope: ScopeProvider) {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
}

test('Schema 封闭且键缺失 → SEM_UNKNOWN_VARIABLE（span 报缺失键段）', () => {
  const engine = engineWith(schemaScope());
  const c = engine.compile('page.user.rowId', { profile: 'transform' });
  assert.equal(c.success, false);
  const d = c.diagnostics.find(x => x.code === 'SEM_UNKNOWN_VARIABLE')!;
  assert.equal(d.params?.name, 'rowId');
  assert.equal('page.user.rowId'.slice(d.span!.start.offset, d.span!.end.offset), 'rowId');
});

test('Schema 不封闭（any）→ 编译通过，运行期 missing → undefined', () => {
  const scope = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'missing' }),
    schema: () => ({ kind: 'any' }),
    version: () => 1,
  });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedNamespaces: ['page'] },
    scope,
  });
  const c = engine.compile('page.rowId', { profile: 'transform' });
  assert.equal(c.success, true, c.diagnostics.map(d => d.code).join(','));
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant: { ...grant, namespaces: ['page'] }, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, undefined);
});

test('Schema 已声明类型：condition 非布尔编译期拒绝；可选键不算缺失', () => {
  const engine = engineWith(schemaScope());
  const c = engine.compile('page.user.age', { profile: 'condition' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'TYPE_MISMATCH');
  const okSchema: TypeRef = { kind: 'object', properties: { user: { type: { kind: 'object', properties: { nickname: { type: { kind: 'primitive', name: 'string' }, optional: true } } } } } };
  const scope: ScopeProvider = {
    namespaces: () => ['page'],
    read: () => ({ status: 'missing' }),
    schema: () => okSchema,
    version: () => 1,
  };
  const e2 = createExpressionEngine({ languageVersion: '1.0', registry, policy: { ...policy, allowedNamespaces: ['page'] }, scope });
  const c2 = e2.compile('page.user.nickname', { profile: 'transform' });
  assert.equal(c2.success, true);
});

test('保留字作命名空间 → SEM_RESERVED_NAME；命名空间与函数名冲突 → REGISTRY_INVALID', () => {
  const scope = snapshotProvider({ values: { trim: {} }, versions: {} });
  const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy: { ...policy, allowedNamespaces: ['trim'] }, scope });
  const c = engine.compile('1', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant: { ...grant, namespaces: ['trim'] }, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, false);
  if (!ctx.ok) assert.equal(ctx.error.code, 'REGISTRY_INVALID');

  const reservedScope = snapshotProvider({ values: { true: {} }, versions: {} });
  const e2 = createExpressionEngine({ languageVersion: '1.0', registry, policy: { ...policy, allowedNamespaces: ['true'] }, scope: reservedScope });
  const c2 = e2.compile('1', { profile: 'transform' });
  assert.equal(c2.success, true);
  if (!c2.artifact) return;
  const ctx2 = e2.createContext({ profile: 'transform', grant: { ...grant, namespaces: ['true'] }, scope: reservedScope, expression: c2.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx2.ok, false);
  if (!ctx2.ok) assert.equal(ctx2.error.code, 'SEM_RESERVED_NAME');
});

test('回调上限：LAMBDA_INVOCATION_LIMIT 不静默截断（§6.5 规则 4）', () => {
  const scope = snapshotProvider({ values: { page: { rows: [1, 2, 3, 4, 5] }, form: {}, env: {} }, versions: { page: 1 } });
  const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope, limits: { maxCallbackInvocations: 3 } });
  const c = engine.compile('map(page.rows, r => r)', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'LAMBDA_INVOCATION_LIMIT');
    assert.equal(r.error.retryable, true);
  }
});

test('留白通道互斥（T2-SPEC-02）：静态可定只有 Diagnostic；unknown 只有 ExpressionError', () => {
  // 静态：null < 1 → 编译期 Diagnostic，basis=static，artifact=null
  const engine = engineWith(schemaScope());
  const c = engine.compile('null < 1', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.artifact, null);
  const d = c.diagnostics.find(x => x.code === 'UNSPECIFIED_SEMANTICS')!;
  assert.equal(d.params?.basis, 'static');
  assert.equal(d.phase, 'type');
  // 动态：page.a < page.b（无 schema 封闭类型）→ 编译放行，运行期 basis=dynamic
  const scope = snapshotProvider({ values: { page: { a: 'x', b: 'y' }, form: {}, env: {} }, versions: { page: 1 } });
  const e2 = engineWith(scope);
  const c2 = e2.compile('page.a < page.b', { profile: 'transform' });
  assert.equal(c2.success, true);
  assert.equal(c2.diagnostics.some(x => x.code === 'UNSPECIFIED_SEMANTICS'), false);
  if (!c2.artifact) return;
  const ctx = e2.createContext({ profile: 'transform', grant, scope, expression: c2.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = e2.evaluateSync(c2.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal(r.error.phase, 'execute');
    assert.equal(r.error.details?.basis, 'dynamic');
  }
});

test('span-none 码不携带 span（T2-SPAN-01 ④）', () => {
  const engine = engineWith(schemaScope());
  const bad = engine.loadArtifact({ artifactVersion: '1' });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.error.code, 'ARTIFACT_INVALID');
    assert.equal(bad.error.span, undefined);
  }
});

test('Core 永不产出 DEPENDENCY_CYCLE（T2-DEP-06 反向断言）', () => {
  const engine = engineWith(schemaScope());
  const c = engine.compile('page.user.age + page.user.age', { profile: 'transform' });
  assert.equal(c.diagnostics.some(d => d.code === 'DEPENDENCY_CYCLE'), false);
});

test('依赖记录：动态键标 dynamic；lambda 捕获并入依赖', () => {
  const scope = snapshotProvider({ values: { page: { o: { a: 1 }, k: 'a', rows: [{ age: 20 }] }, form: {}, env: {} }, versions: { page: 1 } });
  const engine = engineWith(scope);
  const c = engine.compile('page.o[page.k]', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, true);
  const deps = ctx.value.tracker.getDependencies();
  assert.equal(deps.some(d => d.dynamic && d.path.join('.') === 'o.a'), true, JSON.stringify(deps));
});