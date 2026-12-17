/**
 * 批 1 测试：page/ 分层上下文装配（§5.4 规则 7/8、§7.2.1）+ component/ 属性绑定（§11.1、§16.3）。
 * 每条用例的判据出处写在用例名后的注释里；正/负对照成对出现（G.5 口径）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExpressionEngine, ok, snapshotProvider,
} from '@lowcode-expr/core';
import type { CapabilityGrant, ExpressionEngine, SecurityPolicy, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import {
  assembleScopeSnapshot, assertNamespaceRegistration, compileBinding, evaluateBinding,
} from '@lowcode-expr/adapter';
import type { ComponentExpressionBinding, ContextLayer } from '@lowcode-expr/adapter';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const STRING: TypeRef = { kind: 'primitive', name: 'string' };

/**
 * 内容判等辅助：§9.1 冻结值是 null 原型对象，deepStrictEqual 会连原型一起比，
 * 而本批断言只关心数据内容（原型形状另有 Object.isFrozen / getPrototypeOf 断言承载）。
 */
function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v));
}

/**
 * 装配引擎。scope 必须显式注入（ADR-0002 第 1 条）：缺省时编译面命名空间集取策略白名单，
 * 与执行期 Provider 的 namespaces() 不同源会让 contextFingerprint（D.6）必然漂移 → VERSION_MISMATCH。
 * 这里按执行期快照的命名空间集装配，schema 两侧都未声明（'__none__' 编码同源）。
 */
function makeEngine(namespaces: readonly string[] = ['page']): ExpressionEngine {
  const registry = registerStandardFunctions().buildSnapshot();
  const policy: SecurityPolicy = {
    tenantId: 't1',
    userId: 'platform',
    permissions: [],
    allowedNamespaces: ['page', 'global', 'form'],
    allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties: [{ namespace: 'page', pathPattern: 'user.**', access: 'read' }],
    maxExecutionTime: 50,
    policyVersion: 'p1',
  };
  const scope = snapshotProvider({
    values: Object.fromEntries(namespaces.map((ns) => [ns, {}])),
    versions: {},
  });
  return createExpressionEngine({ languageVersion: '1.0.0', registry, policy, scope });
}

function makeGrant(overrides: Partial<CapabilityGrant> = {}): CapabilityGrant {
  return {
    subjectId: 'u1',
    tenantId: 't1',
    profile: 'pure-sync',
    namespaces: ['page'],
    functions: [],
    capabilities: [],
    propertyRules: [{ namespace: 'page', pathPattern: 'user.**', access: 'read' }],
    policyVersion: 'p1',
    ...overrides,
  };
}

function makeBinding(overrides: Partial<ComponentExpressionBinding> = {}): ComponentExpressionBinding {
  return {
    expressionId: 'expr-1',
    source: 'page.user.age',
    languageVersion: '1.0.0',
    profile: 'pure-sync',
    expectedType: NUMBER,
    schemaVersion: 's1',
    registryFingerprint: 'fp-placeholder',
    ...overrides,
  };
}

const PAGE_SNAPSHOT = { values: { page: { user: { age: 20, name: 'a' } } }, versions: { page: 1 } };

// ---------- page/ 分层装配 ----------

test('就近覆盖：近层键覆盖远层同键，远层其余键保留（§5.4 规则 8）', () => {
  const layers: ContextLayer[] = [
    { level: 'global', values: { page: { user: { name: 'g', age: 1 }, flag: true } } },
    { level: 'page', values: { page: { user: { name: 'p' } } } },
  ];
  const snap = assembleScopeSnapshot(layers);
  assert.deepEqual(plain(snap.values.page), { user: { name: 'p', age: 1 }, flag: true });
  // null 原型 + 冻结是 §9.1 值模型的构造形状，单独断言（不与内容判等混用）
  assert.equal(Object.getPrototypeOf(snap.values.page), null);
});

test('三层同键对象逐层叠加（global→page→component 不丢中间层）', () => {
  const layers: ContextLayer[] = [
    { level: 'global', values: { page: { u: { a: 1 } } } },
    { level: 'page', values: { page: { u: { b: 2 } } } },
    { level: 'component', values: { page: { u: { c: 3 } } } },
  ];
  const snap = assembleScopeSnapshot(layers);
  assert.deepEqual(plain(snap.values.page), { u: { a: 1, b: 2, c: 3 } });
});

test('数组整体替换，不按下标合并（ADR-0003 合并口径）', () => {
  const layers: ContextLayer[] = [
    { level: 'global', values: { page: { rows: [1, 2, 3] } } },
    { level: 'page', values: { page: { rows: [9] } } },
  ];
  const snap = assembleScopeSnapshot(layers);
  assert.deepEqual(plain(snap.values.page), { rows: [9] });
});

test('装配期冻结：深拷贝脱离宿主，装配后改宿主不影响快照（§5.4 规则 8「覆盖结果在装配期冻结」）', () => {
  const host = { user: { name: 'g' } };
  const snap = assembleScopeSnapshot([{ level: 'page', values: { page: host } }]);
  host.user.name = 'mutated';
  assert.equal((snap.values.page as { user: { name: string } }).user.name, 'g');
  assert.ok(Object.isFrozen(snap.values));
  assert.ok(Object.isFrozen(snap.values.page));
});

test('危险键在装配期拒绝：UNSAFE_PROPERTY（§7.2.1 项 4，负对照）', () => {
  const layer: ContextLayer = { level: 'page', values: { page: { ['__proto__']: { x: 1 } } } };
  assert.throws(
    () => assembleScopeSnapshot([layer]),
    (e: { code: string }) => e.code === 'UNSAFE_PROPERTY',
  );
});

test('层序乱序拒绝：近层排在远层前 → INVALID_EXPRESSION_VALUE（覆盖结果必须确定）', () => {
  const layers: ContextLayer[] = [
    { level: 'page', values: { page: { a: 1 } } },
    { level: 'global', values: { page: { b: 2 } } },
  ];
  assert.throws(
    () => assembleScopeSnapshot(layers),
    (e: { code: string; details?: { field?: string } }) => e.code === 'INVALID_EXPRESSION_VALUE' && e.details?.field === 'layers[1].level',
  );
});

test('非法 level 取值拒绝（fail-closed，持久化边界）', () => {
  const layers = [{ level: 'session', values: { page: {} } }] as unknown as ContextLayer[];
  assert.throws(
    () => assembleScopeSnapshot(layers),
    (e: { code: string }) => e.code === 'INVALID_EXPRESSION_VALUE',
  );
});

test('versions 跨层取最大值、缺省 0（§5.4 规则 6 命名空间级版本）', () => {
  const layers: ContextLayer[] = [
    { level: 'global', values: { page: { a: 1 }, global: { g: 1 } }, versions: { page: 2 } },
    { level: 'page', values: { page: { b: 2 } }, versions: { page: 5 } },
  ];
  const snap = assembleScopeSnapshot(layers);
  assert.equal(snap.versions.page, 5);
  assert.equal(snap.versions.global, 0);
});

test('保留命名空间注册面：租户/页面级拒绝、平台级放行（§5.4 规则 7，正负对照）', () => {
  assert.throws(
    () => assertNamespaceRegistration('page', 'tenant'),
    (e: { code: string; phase: string }) => e.code === 'SEM_RESERVED_NAME' && e.phase === 'semantic',
  );
  assert.throws(
    () => assertNamespaceRegistration('global', 'page'),
    (e: { code: string }) => e.code === 'SEM_RESERVED_NAME',
  );
  assertNamespaceRegistration('page', 'platform'); // 平台装配注册保留名合法
  assertNamespaceRegistration('custom', 'tenant'); // 非保留名租户可注册（§3.3 扩展面）
});

test('namespaces 与 Registry 名集互斥：交集非空 → REGISTRY_INVALID（§5.4 规则 7）', () => {
  const registry = registerStandardFunctions().buildSnapshot();
  assert.throws(
    () => assembleScopeSnapshot([{ level: 'page', values: { map: { x: 1 } } }], { registry }),
    (e: { code: string; details?: { name?: string } }) => e.code === 'REGISTRY_INVALID' && e.details?.name === 'map',
  );
});

test('端到端：装配快照 → createContext → evaluateSync（§16.3 通路）', () => {
  const engine = makeEngine();
  const snap = assembleScopeSnapshot([
    { level: 'global', values: { page: { user: { name: 'g', age: 1 } } } },
    { level: 'page', values: { page: { user: { name: 'p' } } } },
  ]);
  const compiled = engine.compile('page.user.name', { profile: 'pure-sync', expressionId: 'e2e-1' });
  assert.equal(compiled.success, true);
  const ctx = engine.createContext({
    profile: 'pure-sync', grant: makeGrant(), scope: snap,
    expression: compiled.artifact!, traceId: 'tr-1', tenantId: 't1',
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const out = engine.evaluateSync(compiled.artifact!, ctx.value);
  assert.deepEqual(out, ok('p'));
  engine.dispose();
});

// ---------- component/ 属性绑定 ----------

test('D.6 负对照：编译期与执行期命名空间集不同源 → VERSION_MISMATCH（不静默降级）', () => {
  const engine = makeEngine(['page', 'global']); // 编译面两个命名空间
  const compiled = engine.compile('page.user.age', { profile: 'pure-sync' });
  assert.equal(compiled.success, true);
  const ctx = engine.createContext({
    profile: 'pure-sync', grant: makeGrant(), scope: PAGE_SNAPSHOT, // 执行面只有 page
    expression: compiled.artifact!, traceId: 'tr-d6', tenantId: 't1',
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const out = engine.evaluateSync(compiled.artifact!, ctx.value);
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'VERSION_MISMATCH');
  engine.dispose();
});

test('compileBinding 成功：expressionId 透传、绑定八项写入产物（§11.1）', () => {
  const engine = makeEngine();
  const res = compileBinding(engine, makeBinding());
  assert.equal(res.success, true);
  assert.equal(res.artifact!.expressionId, 'expr-1');
  assert.equal(res.artifact!.profile, 'pure-sync');
  engine.dispose();
});

test('compileBinding 拒绝越档 profile：PROFILE_NOT_ALLOWED/security（§11.1 仅 pure-sync|template，负对照）', () => {
  const engine = makeEngine();
  const res = compileBinding(engine, makeBinding({ profile: 'transform' as 'pure-sync' }));
  assert.equal(res.success, false);
  assert.equal(res.artifact, null);
  assert.equal(res.diagnostics.length, 1);
  assert.equal(res.diagnostics[0].code, 'PROFILE_NOT_ALLOWED');
  assert.equal(res.diagnostics[0].phase, 'security');
  engine.dispose();
});

test('compileBinding 拒绝空 source：ARTIFACT_INVALID + params.field（持久化边界 fail-closed）', () => {
  const engine = makeEngine();
  const res = compileBinding(engine, makeBinding({ source: '' }));
  assert.equal(res.success, false);
  assert.equal(res.diagnostics[0].code, 'ARTIFACT_INVALID');
  assert.equal(res.diagnostics[0].params?.field, 'source');
  engine.dispose();
});

test('compileBinding 拒绝 null 绑定（fail-closed）', () => {
  const engine = makeEngine();
  const res = compileBinding(engine, null as unknown as ComponentExpressionBinding);
  assert.equal(res.success, false);
  assert.equal(res.diagnostics[0].code, 'ARTIFACT_INVALID');
  engine.dispose();
});

test('compileBinding 拒绝 languageVersion 漂移：VERSION_MISMATCH（不静默按新语义编译旧绑定）', () => {
  const engine = makeEngine();
  const res = compileBinding(engine, makeBinding({ languageVersion: '0.9.0' }));
  assert.equal(res.success, false);
  assert.equal(res.diagnostics[0].code, 'VERSION_MISMATCH');
  engine.dispose();
});

test('evaluateBinding 成功：值过 expectedType 收窄（§16.3 setComponentProp 前置）', () => {
  const engine = makeEngine();
  const binding = makeBinding();
  const compiled = compileBinding(engine, binding);
  assert.equal(compiled.success, true);
  const out = evaluateBinding(engine, compiled.artifact!, binding, {
    grant: makeGrant(), scope: PAGE_SNAPSHOT, tenantId: 't1', traceId: 'tr-2',
  });
  assert.deepEqual(out, ok(20));
  engine.dispose();
});

test('evaluateBinding 类型收窄失败：TYPE_MISMATCH（expectedType=string 对 number 值，负对照）', () => {
  const engine = makeEngine();
  const binding = makeBinding({ expectedType: STRING });
  const compiled = compileBinding(engine, binding);
  assert.equal(compiled.success, true); // 无 Schema 时推导 unknown，编译期约束跳过（§9.2 第一阶段口径）
  const out = evaluateBinding(engine, compiled.artifact!, binding, {
    grant: makeGrant(), scope: PAGE_SNAPSHOT, tenantId: 't1', traceId: 'tr-3',
  });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

test('evaluateBinding 收窄不依赖产物自带约束：产物无 expectedType 时绑定腿仍拒（M5 变异靶，§16.3）', () => {
  const engine = makeEngine();
  // 刻意绕过 compileBinding：产物不带 expectedType（模拟旧产物/外部产物），
  // 引擎第一道闸放行，收窄义务完全落在 evaluateBinding 的 unwrapResult 腿上。
  const compiled = engine.compile('page.user.age', { profile: 'pure-sync', expressionId: 'expr-1' });
  assert.equal(compiled.success, true);
  assert.equal(compiled.artifact!.expectedType, undefined);
  const binding = makeBinding({ expectedType: STRING });
  const out = evaluateBinding(engine, compiled.artifact!, binding, {
    grant: makeGrant(), scope: PAGE_SNAPSHOT, tenantId: 't1', traceId: 'tr-3b',
  });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

test('evaluateBinding 授权拒绝：propertyRules 空集 → ACCESS_DENIED（§7.5.1 缺省全拒，负对照）', () => {
  const engine = makeEngine();
  const binding = makeBinding();
  const compiled = compileBinding(engine, binding);
  assert.equal(compiled.success, true);
  const out = evaluateBinding(engine, compiled.artifact!, binding, {
    grant: makeGrant({ propertyRules: [] }), scope: PAGE_SNAPSHOT, tenantId: 't1', traceId: 'tr-4',
  });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'ACCESS_DENIED');
  engine.dispose();
});

test('template 档绑定：插值产出字符串（§11.1 两档之二，正对照）', () => {
  const engine = makeEngine();
  const binding = makeBinding({ source: '`${page.user.name}`', profile: 'template', expectedType: STRING });
  const compiled = compileBinding(engine, binding);
  assert.equal(compiled.success, true);
  const out = evaluateBinding(engine, compiled.artifact!, binding, {
    grant: makeGrant({ profile: 'template' }), scope: PAGE_SNAPSHOT, tenantId: 't1', traceId: 'tr-5',
  });
  assert.deepEqual(out, ok('a'));
  engine.dispose();
});