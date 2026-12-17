/**
 * 批 2 测试：event/ 条件判断 + 流程级外层预算（§11.2）、api/ 五类映射（§11.3）、
 * form/ 字段规则与校验收窄（§11.4、A.1 末条）。正/负对照成对。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, ok, snapshotProvider } from '@lowcode-expr/core';
import type { CapabilityGrant, ExpressionEngine, ScopeSnapshot, SecurityPolicy, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import {
  compileCondition, evaluateCondition, createFlowBudget,
  compileApiMapping, evaluateApiMapping,
  compileFieldRule, evaluateFieldRule, validatorExpectedType, FIELD_KIND_PROFILE,
} from '@lowcode-expr/adapter';
import type { ApiMappingKind, FormFieldKind } from '@lowcode-expr/adapter';

const STRING: TypeRef = { kind: 'primitive', name: 'string' };
const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };

function makeEngine(): ExpressionEngine {
  const registry = registerStandardFunctions().buildSnapshot();
  const policy: SecurityPolicy = {
    tenantId: 't1', userId: 'platform', permissions: [],
    allowedNamespaces: ['form', 'api', 'page'],
    allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties: [
      { namespace: 'form', pathPattern: '**', access: 'read' },
      { namespace: 'api', pathPattern: '**', access: 'read' },
    ],
    maxExecutionTime: 50, policyVersion: 'p1',
  };
  const scope = snapshotProvider({ values: { form: {}, api: {}, page: {} }, versions: {} });
  return createExpressionEngine({ languageVersion: '1.0.0', registry, policy, scope });
}

function makeGrant(profile: CapabilityGrant['profile']): CapabilityGrant {
  return {
    subjectId: 'u1', tenantId: 't1', profile,
    namespaces: ['form', 'api'], functions: [], capabilities: [],
    propertyRules: [
      { namespace: 'form', pathPattern: '**', access: 'read' },
      { namespace: 'api', pathPattern: '**', access: 'read' },
    ],
    policyVersion: 'p1',
  };
}

// 快照必须携带与引擎装配 scope 相同的命名空间集（D.6：namespaces() 清单本身入指纹）
const FORM_SNAPSHOT: ScopeSnapshot = { values: { form: { amount: 1500, age: 15, price: 3, qty: 4, list: [1, 2] }, api: {}, page: {} }, versions: {} };
const API_SNAPSHOT: ScopeSnapshot = { values: { api: { getUser: { data: { name: 'a' } } }, form: {}, page: {} }, versions: {} };

function input(profile: CapabilityGrant['profile'], scope: ScopeSnapshot) {
  return { grant: makeGrant(profile), scope, tenantId: 't1', traceId: 'tr-b2' };
}

// ---------- event/ ----------

test('条件判断：form.amount >= 1000 真/假两腿（§11.2 示例，正对照）', () => {
  const engine = makeEngine();
  const compiled = compileCondition(engine, 'form.amount >= 1000', 'cond-1');
  assert.equal(compiled.success, true);
  const hi = evaluateCondition(engine, compiled.artifact!, input('condition', FORM_SNAPSHOT));
  assert.deepEqual(hi, ok(true));
  // 第二腿换数据必须推进版本（§8.3 规则 1 写侧顺序：先 version 后 invalidate）——
  // 第三阶段结果缓存以依赖版本为唯一新鲜度权威（§8.4 L2326），同版本换数据属宿主违约，
  // 会命中旧值。原 versions:{} 两腿同 0 是第二阶段无缓存时的遗留写法，随缓存交付对齐契约。
  const lo = evaluateCondition(engine, compiled.artifact!, input('condition', { values: { form: { amount: 500 }, api: {}, page: {} }, versions: { form: 1 } }));
  assert.deepEqual(lo, ok(false));
  engine.dispose();
});

test('condition 非布尔拒绝：truthy 数字 → TYPE_MISMATCH，不做 ToTruth 兜底（A.1 末条，负对照）', () => {
  const engine = makeEngine();
  const compiled = compileCondition(engine, 'form.amount', 'cond-2');
  assert.equal(compiled.success, true); // 无 Schema 推导 unknown，编译期约束跳过
  const out = evaluateCondition(engine, compiled.artifact!, input('condition', FORM_SNAPSHOT));
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.error.code, 'TYPE_MISMATCH');
    assert.equal(out.error.phase, 'type');
  }
  engine.dispose();
});

test('流程预算：表达式执行次数耗尽 → false + exhausted 标注（§11.2 外层预算）', () => {
  const budget = createFlowBudget({ maxExpressionExecutions: 2, maxLoopIterations: 10, maxNodeElapsedMs: 100 });
  assert.equal(budget.tryConsumeExpression(), true);
  assert.equal(budget.tryConsumeExpression(), true);
  assert.equal(budget.tryConsumeExpression(), false);
  assert.equal(budget.snapshot().expressionExecutions, 2);
  assert.equal(budget.snapshot().exhausted, 'expressions');
});

test('流程预算：循环次数独立计数（表达式额度不能替代循环额度）', () => {
  const budget = createFlowBudget({ maxExpressionExecutions: 10, maxLoopIterations: 1, maxNodeElapsedMs: 100 });
  assert.equal(budget.tryConsumeLoopIteration(), true);
  assert.equal(budget.tryConsumeLoopIteration(), false);
  assert.equal(budget.snapshot().exhausted, 'iterations');
  assert.equal(budget.tryConsumeExpression(), true); // 另一维不受影响
});

test('流程预算：单节点耗时按假时钟判定（边界 N/N+1）', () => {
  let now = 100;
  const budget = createFlowBudget({ maxExpressionExecutions: 10, maxLoopIterations: 10, maxNodeElapsedMs: 50, clock: () => now });
  assert.equal(budget.nodeElapsedOk(100), true); // 0ms
  now = 150;
  assert.equal(budget.nodeElapsedOk(100), true); // 恰 50ms
  now = 151;
  assert.equal(budget.nodeElapsedOk(100), false); // 51ms
});

test('流程预算：非法上限 fail-closed（0/负数/非整数 → RangeError，平台装配边界）', () => {
  assert.throws(() => createFlowBudget({ maxExpressionExecutions: 0, maxLoopIterations: 1, maxNodeElapsedMs: 1 }), RangeError);
  assert.throws(() => createFlowBudget({ maxExpressionExecutions: 1, maxLoopIterations: -1, maxNodeElapsedMs: 1 }), RangeError);
  assert.throws(() => createFlowBudget({ maxExpressionExecutions: 1, maxLoopIterations: 1, maxNodeElapsedMs: 1.5 }), RangeError);
});

// ---------- api/ ----------

test('响应映射：api.getUser.data.name（§3.3 api 命名空间，正对照）', () => {
  const engine = makeEngine();
  const def = { kind: 'response' as const, expressionId: 'api-1', source: 'api.getUser.data.name' };
  const compiled = compileApiMapping(engine, def);
  assert.equal(compiled.success, true);
  assert.equal(compiled.artifact!.profile, 'transform');
  const out = evaluateApiMapping(engine, compiled.artifact!, def, input('transform', API_SNAPSHOT));
  assert.deepEqual(out, ok('a'));
  engine.dispose();
});

test('五类映射全部固定 transform 档（§11.3 五类 × §3.4 能力矩阵）', () => {
  const engine = makeEngine();
  const kinds: ApiMappingKind[] = ['params', 'body', 'headers', 'response', 'error'];
  for (const kind of kinds) {
    const compiled = compileApiMapping(engine, { kind, expressionId: `api-${kind}`, source: 'form.amount' });
    assert.equal(compiled.success, true, kind);
    assert.equal(compiled.artifact!.profile, 'transform', kind);
  }
  engine.dispose();
});

test('非法 kind 拒绝：ARTIFACT_INVALID + params.field（持久化边界 fail-closed，负对照）', () => {
  const engine = makeEngine();
  const compiled = compileApiMapping(engine, { kind: 'query' as ApiMappingKind, expressionId: 'x', source: '1' });
  assert.equal(compiled.success, false);
  assert.equal(compiled.diagnostics[0].code, 'ARTIFACT_INVALID');
  assert.equal(compiled.diagnostics[0].params?.field, 'kind');
  engine.dispose();
});

test('请求参数映射 + expectedType：对象值对 string 期望 → 编译期 TYPE_MISMATCH（推导已知，静态拒绝）', () => {
  const engine = makeEngine();
  const def = { kind: 'params' as const, expressionId: 'api-p', source: '{ id: form.age }', expectedType: STRING };
  const compiled = compileApiMapping(engine, def);
  assert.equal(compiled.success, false);
  assert.equal(compiled.diagnostics.some((d) => d.code === 'TYPE_MISMATCH' && d.severity === 'error'), true);
  engine.dispose();
});

test('API 映射运行期收窄不依赖产物约束：产物无 expectedType 时 def 腿仍拒（unwrapResult 变异靶）', () => {
  const engine = makeEngine();
  const compiled = engine.compile('form.age', { profile: 'transform', expressionId: 'api-p2' });
  assert.equal(compiled.success, true);
  assert.equal(compiled.artifact!.expectedType, undefined);
  const def = { kind: 'params' as const, expressionId: 'api-p2', source: 'form.age', expectedType: STRING };
  const out = evaluateApiMapping(engine, compiled.artifact!, def, input('transform', FORM_SNAPSHOT));
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

// ---------- form/ ----------

test('validatorExpectedType 形状：union 两腿，object 腿含 valid/message?/params?（§11.4 L2594）', () => {
  const t = validatorExpectedType();
  assert.equal(t.kind, 'union');
  if (t.kind !== 'union') return;
  assert.equal(t.members.length, 2);
  assert.deepEqual(t.members[0], { kind: 'primitive', name: 'boolean' });
  const obj = t.members[1];
  assert.equal(obj.kind, 'object');
  if (obj.kind !== 'object') return;
  assert.deepEqual(obj.properties.valid, { type: { kind: 'primitive', name: 'boolean' } });
  assert.equal(obj.properties.message.optional, true);
  assert.equal(obj.properties.params.optional, true);
});

test('validate 布尔腿：form.age >= 18 → false（正对照）', () => {
  const engine = makeEngine();
  const rule = { kind: 'validate' as const, expressionId: 'f-1', source: 'form.age >= 18' };
  const compiled = compileFieldRule(engine, rule);
  assert.equal(compiled.success, true);
  assert.equal(compiled.artifact!.profile, 'validator');
  const out = evaluateFieldRule(engine, compiled.artifact!, rule, input('validator', FORM_SNAPSHOT));
  assert.deepEqual(out, ok(false));
  engine.dispose();
});

test('validate ValidationResult 腿：{ valid: false, message } 对象通过（正对照）', () => {
  const engine = makeEngine();
  const rule = { kind: 'validate' as const, expressionId: 'f-2', source: "{ valid: false, message: 'too young' }" };
  const compiled = compileFieldRule(engine, rule);
  assert.equal(compiled.success, true);
  const out = evaluateFieldRule(engine, compiled.artifact!, rule, input('validator', FORM_SNAPSHOT));
  assert.equal(out.ok, true);
  if (out.ok) assert.deepEqual(JSON.parse(JSON.stringify(out.value)), { valid: false, message: 'too young' });
  engine.dispose();
});

test('validate 数字拒绝：0/15 落两腿之外 → TYPE_MISMATCH，无 truthy 兜底（§11.4，负对照）', () => {
  const engine = makeEngine();
  const rule = { kind: 'validate' as const, expressionId: 'f-3', source: 'form.age' };
  const compiled = compileFieldRule(engine, rule);
  assert.equal(compiled.success, true);
  const out = evaluateFieldRule(engine, compiled.artifact!, rule, input('validator', FORM_SNAPSHOT));
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

test('validate 任意对象拒绝：{ foo: 1 } 缺 valid → 编译期 TYPE_MISMATCH（推导已知，负对照）', () => {
  const engine = makeEngine();
  const rule = { kind: 'validate' as const, expressionId: 'f-4', source: '{ foo: 1 }' };
  const compiled = compileFieldRule(engine, rule);
  assert.equal(compiled.success, false);
  assert.equal(compiled.diagnostics.some((d) => d.code === 'TYPE_MISMATCH' && d.severity === 'error'), true);
  engine.dispose();
});

test('validate 运行期 union 不依赖产物约束：产物无 expectedType 时数字仍拒（变异靶）', () => {
  const engine = makeEngine();
  // 用数字而非对象做靶：运行期 argumentTypeOk 的 object 腿只比标签（interpreter.ts:244，
  // 第一阶段最小类型口径），任意对象能过 object 腿——该缺口已登记待排，不在本批修 core 语义。
  const compiled = engine.compile('form.age', { profile: 'validator', expressionId: 'f-4b' });
  assert.equal(compiled.success, true);
  assert.equal(compiled.artifact!.expectedType, undefined);
  const rule = { kind: 'validate' as const, expressionId: 'f-4b', source: 'form.age' };
  const out = evaluateFieldRule(engine, compiled.artifact!, rule, input('validator', FORM_SNAPSHOT));
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

test('validate 强制冻结 union：调用方 expectedType=number 覆盖被忽略（M 靶：覆盖即放行 15）', () => {
  const engine = makeEngine();
  const rule = { kind: 'validate' as const, expressionId: 'f-5', source: 'form.age', expectedType: NUMBER };
  const compiled = compileFieldRule(engine, rule);
  assert.equal(compiled.success, true);
  const out = evaluateFieldRule(engine, compiled.artifact!, rule, input('validator', FORM_SNAPSHOT));
  assert.equal(out.ok, false); // 若尊重覆盖，15 对 number 期望会放行
  if (!out.ok) assert.equal(out.error.code, 'TYPE_MISMATCH');
  engine.dispose();
});

test('validate 编译期强制 union：调用方自带匹配 expectedType 也不能放行 { foo: 1 }（M2 靶）', () => {
  const engine = makeEngine();
  const matchingObject: TypeRef = { kind: 'object', properties: { foo: { type: NUMBER } } };
  const rule = { kind: 'validate' as const, expressionId: 'f-6', source: '{ foo: 1 }', expectedType: matchingObject };
  const compiled = compileFieldRule(engine, rule);
  // 冻结 union 下 { foo: 1 } 缺 valid → 编译期 TYPE_MISMATCH；若尊重覆盖则编译通过
  assert.equal(compiled.success, false);
  assert.equal(compiled.diagnostics.some((d) => d.code === 'TYPE_MISMATCH' && d.severity === 'error'), true);
  engine.dispose();
});

test('kind → Profile 冻结映射五档（FIELD_KIND_PROFILE 对账）', () => {
  assert.deepEqual(FIELD_KIND_PROFILE, {
    required: 'condition', visible: 'condition', validate: 'validator', compute: 'pure-sync', options: 'transform',
  });
});

test('required/compute/options 三档端到端（正对照）', () => {
  const engine = makeEngine();
  const cases: Array<[FormFieldKind, string, unknown]> = [
    ['required', 'form.age >= 18', false],
    ['compute', 'form.price * form.qty', 12],
    ['options', 'form.list', [1, 2]],
  ];
  for (const [kind, source, expected] of cases) {
    const rule = { kind, expressionId: `f-${kind}`, source };
    const compiled = compileFieldRule(engine, rule);
    assert.equal(compiled.success, true, kind);
    const out = evaluateFieldRule(engine, compiled.artifact!, rule, input(FIELD_KIND_PROFILE[kind], FORM_SNAPSHOT));
    assert.equal(out.ok, true, kind);
    if (out.ok) assert.deepEqual(JSON.parse(JSON.stringify(out.value)), expected, kind);
  }
  engine.dispose();
});

test('非法 kind 拒绝：ARTIFACT_INVALID（负对照）', () => {
  const engine = makeEngine();
  const compiled = compileFieldRule(engine, { kind: 'readonly' as FormFieldKind, expressionId: 'x', source: '1' });
  assert.equal(compiled.success, false);
  assert.equal(compiled.diagnostics[0].code, 'ARTIFACT_INVALID');
  engine.dispose();
});