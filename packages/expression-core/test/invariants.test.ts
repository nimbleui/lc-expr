/**
 * 不变量加固测试：三条此前"字段/形参存在但从不生效"的缺口。
 *
 * ① estimatedCost 的 readonly 只是类型层承诺——三处消费点共享同一枚未冻结对象（§4.5 / §13.3）；
 * ② assertSafeKey 的 ctx 必填（F-62 判别式联合）在函数体里从不被读，执行绑定在判定现场没发生（§7.2.3）；
 * ③ UNSPECIFIED_SEMANTICS 的二元算子兜底腿漏填 details 五枚键（§13.2 规则 8 / UnspecifiedSemanticsDetails）。
 * 每条都配正对照或反对照，避免恒绿/恒红两种空判据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExpressionEngine, snapshotProvider, lazyProvider, assertSafeKey, SafeKeyViolation,
  createInterpreter, createRegistryBuilder,
} from '@lowcode-expr/core';
import type { CapabilityGrant, CompiledExpression, FunctionDefinition, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);
const policy = {
  tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page'],
  allowedFunctions: fns,
  allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-1', profile: 'transform',
  namespaces: ['page'], functions: fns, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};
const scope = snapshotProvider({ values: { page: { o: { a: 1 } } }, versions: { page: 1 } });

function makeEngine() {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
}

test('estimatedCost 在产出端即冻结：产物与分析共享同一枚只读对象（§4.5 readonly 不再是空承诺）', () => {
  const engine = makeEngine();
  const c = engine.compile('map(page.o, x => 1)', { profile: 'transform' });
  assert.equal(c.success, true, c.diagnostics.map(d => d.code).join(','));
  assert.ok(c.artifact);
  const artifact = c.artifact;
  const a = engine.analyze('map(page.o, x => 1)', { profile: 'transform' });
  assert.equal(Object.isFrozen(artifact.estimatedCost), true);
  assert.equal(Object.isFrozen(a.estimatedCost), true);
  // 冻结必须落在**共享的那枚对象**上：engine 的三处消费点都是按引用搬运 analysis.estimatedCost，
  // 所以只要产出端冻了，任何一条路径交出去的读数都改不动（readonly 此前只挡类型层）。
  const before = artifact.estimatedCost.steps;
  assert.throws(() => { (artifact.estimatedCost as { steps: number }).steps = before + 1; }, TypeError);
  assert.equal(artifact.estimatedCost.steps, before);
  // 正对照：冻结只针对成本三元组，不波及产物其余字段的可读性
  assert.equal(typeof artifact.sourceHash, 'string');
});

test('assertSafeKey 真正消费 ctx：interpreter 支把 executionId 钉进哨兵，compiler 支无值', () => {
  const engine = makeEngine();
  const c = engine.compile('page.o.a', { profile: 'transform' });
  assert.equal(c.success, true);
  assert.ok(c.artifact);
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 'tr', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  assert.ok(ctx.ok);

  // interpreter 支：ctx 必填，哨兵必须带上该次执行的标识（§7.2.3 的"绑定到哪一次执行的哪个键"）
  let caught: unknown;
  try {
    assertSafeKey('__proto__', { callSite: 'interpreter', ctx: ctx.value });
  } catch (x) { caught = x; }
  assert.ok(caught instanceof SafeKeyViolation);
  assert.equal(caught.executionId, ctx.value.executionId);
  assert.equal(caught.rawKey, '__proto__');
  assert.equal(caught.callSite, 'interpreter');

  // 反对照：compiler 支类型上不可能有 ctx，哨兵不得凭空带执行标识
  let compilerCaught: unknown;
  try {
    assertSafeKey('constructor', { callSite: 'compiler' });
  } catch (x) { compilerCaught = x; }
  assert.ok(compilerCaught instanceof SafeKeyViolation);
  assert.equal(compilerCaught.executionId, undefined);

  // 正对照：安全键不抛，ctx 消费不影响判定结论
  assert.doesNotThrow(() => assertSafeKey('safeKey', { callSite: 'interpreter', ctx: ctx.value }));
});

test('UNSPECIFIED_SEMANTICS 兜底腿带齐五枚键（§13.2 规则 8，白盒：表外算子绕过 parseNode 白名单）', () => {
  const engine = makeEngine();
  const c = engine.compile('1 + 2', { profile: 'transform' });
  assert.equal(c.success, true);
  assert.ok(c.artifact);
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 'tr', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  assert.ok(ctx.ok);
  // 该 default 腿对任何过了 parseNode（BINARY_OPS 白名单）的产物都不可达，
  // 因此只能白盒构造一枚表外算子来验证它的载荷完整性——这正是兜底腿存在的意义。
  const badExpr = {
    ...c.artifact,
    ast: { ...c.artifact.ast, operator: '^' },
  } as unknown as CompiledExpression;
  const recorder = { push: () => {}, finish: (s: unknown) => s };
  const interp = createInterpreter(badExpr, ctx.value, {
    analysis: { resolvedCalls: new Map() },
    trace: recorder,
  } as never);
  const r = interp.runSync();
  assert.equal(r.ok, false);
  assert.ok(!r.ok);
  assert.equal(r.error.code, 'UNSPECIFIED_SEMANTICS');
  assert.deepEqual(r.error.details, {
    route: 'arithmetic', leftType: 'number', rightType: 'number', construct: 'Binary', basis: 'dynamic',
  });
  // 正对照：同一构造换成合法算子即正常求值，证明失败来自算子而非白盒载体本身
  const okExpr = { ...c.artifact } as CompiledExpression;
  const okInterp = createInterpreter(okExpr, ctx.value, { analysis: { resolvedCalls: new Map() }, trace: recorder } as never);
  const okR = okInterp.runSync();
  assert.equal(okR.ok, true);
  assert.ok(okR.ok);
  assert.equal(okR.value, 3);
});

/** 造一枚最小可用的同步函数定义，只替换被测的那一处签名。 */
function defWith(over: Partial<FunctionDefinition>): FunctionDefinition {
  return {
    name: 'sigProbe', version: '1.0.0', description: 'signature probe', category: 'test',
    params: [{ name: 'x', type: { kind: 'any' }, required: true }],
    returns: { kind: 'primitive', name: 'number' },
    pure: true, async: false, trust: 'platform',
    allowedProfiles: ['transform'], requiredCapabilities: [], cost: 1,
    execute: () => 1,
    ...over,
  };
}
const PROMISE: TypeRef = { kind: 'promise', value: { kind: 'primitive', name: 'number' } };
const FN: TypeRef = { kind: 'function', params: [{ kind: 'any' }], returns: { kind: 'any' } };

test('§9.1 规则 6 注册期拦截：promise 腿任何位置都拒，function 腿只允许 lambda 位顶层', () => {
  const rejects: [string, FunctionDefinition][] = [
    ['returns 套 promise', defWith({ returns: PROMISE })],
    ['非 lambda 参数位带 function', defWith({ params: [{ name: 'x', type: FN, required: true }] })],
    ['returns 带 function', defWith({ returns: FN })],
    ['参数位嵌套 promise', defWith({ params: [{ name: 'x', type: { kind: 'array', element: PROMISE }, required: true }] })],
  ];
  for (const [label, def] of rejects) {
    const r = createRegistryBuilder().register(def);
    assert.equal(r.ok, false, label);
    assert.ok(!r.ok);
    assert.equal(r.error.code, 'REGISTRY_INVALID', label);
    assert.equal(r.error.details?.reason, 'signature-leg-invalid', label);
  }
  // 正对照①：标准库 10 个高阶原语在 lambda 位声明 function 腿，必须照常注册成功
  assert.equal(registerStandardFunctions().buildSnapshot().definitions.length > 0, true);
  // 正对照②：纯值签名照常通过（判据不是恒红）
  assert.equal(createRegistryBuilder().register(defWith({})).ok, true);
  // 正对照③：lambda 位顶层 function 腿合法，但其 returns 再套 promise 仍须拒
  const ho: FunctionDefinition = {
    ...defWith({}), name: 'hoProbe', trust: 'builtin', execute: undefined,
    executeHigherOrder: () => 1,
    params: [{ name: 'x', type: FN, required: true }],
    higherOrder: {
      paramIndexes: [0], arity: 1, argumentTypes: [{ kind: 'any' }],
      returns: { kind: 'any' }, maxInvocations: 10, evaluationOrder: 'sequential', nested: false,
    },
  };
  assert.equal(createRegistryBuilder().register(ho).ok, true);
  const badHo: FunctionDefinition = {
    ...ho, higherOrder: { ...ho.higherOrder!, returns: PROMISE },
  };
  const r = createRegistryBuilder().register(badHo);
  assert.equal(r.ok, false);
  assert.ok(!r.ok);
  assert.equal(r.error.details?.reason, 'signature-leg-invalid');
});

test('§9.1 规则 6 编译期拦截：expectedType / 变量 Schema / 推断结果三面都拦', () => {
  const engine = makeEngine();
  // ① expectedType 带 promise 腿
  const c1 = engine.compile('1', { profile: 'transform', expectedType: PROMISE });
  assert.equal(c1.success, false);
  const d1 = c1.diagnostics.find(d => d.params?.locus === 'expectedType');
  assert.ok(d1);
  assert.equal(d1.code, 'TYPE_MISMATCH');
  assert.equal(d1.phase, 'type');

  // ② 变量 Schema 根带 function 腿（即使表达式只读到 number 腿，Schema 本身非法也要拦）
  const schemaScope = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'ok', value: 1 }),
    version: () => 1,
    schema: () => ({ kind: 'object', properties: { a: { type: { kind: 'primitive', name: 'number' } }, f: { type: FN } } }),
  });
  const e2 = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope: schemaScope });
  const c2 = e2.compile('page.a', { profile: 'transform' });
  assert.equal(c2.success, false);
  const d2 = c2.diagnostics.find(d => d.params?.locus === 'schema');
  assert.ok(d2);
  assert.equal(d2.params?.namespace, 'page');

  // ③ 非法 Schema 腿被读到 → 流进推断结果，inferredType 面也拦
  const schemaScope3 = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'ok', value: 1 }),
    version: () => 1,
    schema: () => ({ kind: 'object', properties: { f: { type: FN } } }),
  });
  const e3 = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope: schemaScope3 });
  const c3 = e3.compile('page.f', { profile: 'transform' });
  assert.equal(c3.success, false);
  assert.ok(c3.diagnostics.some(d => d.params?.locus === 'inferredType'));

  // 正对照：同一引擎、合法 Schema 与合法 expectedType 不产任何 locus 诊断
  const good = engine.compile('1', { profile: 'transform', expectedType: { kind: 'primitive', name: 'number' } });
  assert.equal(good.success, true, good.diagnostics.map(d => d.code).join(','));
  assert.equal(good.diagnostics.some(d => d.params?.locus !== undefined), false);
});
