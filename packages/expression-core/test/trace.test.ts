/**
 * Trace 观测面测试（§13.1 / §13.3）。
 *
 * 为什么单独成文：此前全仓对 ctx.trace.events 的**内容**零断言（只断言过 traceId 非空），
 * 于是四个"字段存在但恒不携带信息"的缺陷长期不可见——read.type 恒 unknown、
 * eval/call 的 elapsedMs 恒 0、deny.rule 恒等于 code、callback.lambdaOf 恒等于 nodeId。
 * 本文件逐条钉死它们的真实取值，并各配正对照，避免"恒红"或"恒绿"两种空判据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider, lazyProvider, preorder } from '@lowcode-expr/core';
import type { CapabilityGrant, FunctionDefinition, TraceEvent } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);

const policy = {
  tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page', 'secret'],
  allowedFunctions: [...fns, 'tick'],
  allowedProperties: [
    { namespace: 'page', pathPattern: 'user.**', access: 'read' as const },
    { namespace: 'page', pathPattern: 'rows.**', access: 'read' as const },
    { namespace: 'page', pathPattern: 'o.**', access: 'read' as const },
    { namespace: 'secret', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-1', profile: 'transform',
  namespaces: ['page'],                       // 刻意不含 secret：命名空间层拒绝用
  functions: policy.allowedFunctions,
  capabilities: [],
  propertyRules: policy.allowedProperties,
  policyVersion: 'v1',
};

const pageData = {
  user: { age: 3, name: 'n', ok: true, nil: null },
  rows: [{ age: 1 }, { age: 2 }],
  o: { a: 1 },
  other: 1,
};

function makeEngine(extra: FunctionDefinition[] = [], clock?: () => number, scope = snapshotProvider({ values: { page: pageData, secret: { x: 1 } }, versions: { page: 1, secret: 1 } })) {
  let builder = registerStandardFunctions();
  for (const f of extra) assert.equal(builder.register(f).ok, true);
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry: builder.buildSnapshot(),
    policy: { ...policy, allowedFunctions: [...policy.allowedFunctions, ...extra.map(f => f.name)] },
    scope, clock,
  });
  return { engine, scope };
}

/** 编译 + 建上下文 + 同步求值，返回轨迹事件数组；任一步失败即断言失败（不静默跳过）。 */
function run(source: string, opts: { engine: ReturnType<typeof makeEngine>['engine']; scope: ReturnType<typeof makeEngine>['scope']; grant?: CapabilityGrant }) {
  const c = opts.engine.compile(source, { profile: 'transform' });
  assert.equal(c.success, true, c.diagnostics.map(d => `${d.code}:${d.message}`).join(','));
  assert.ok(c.artifact);
  const ctx = opts.engine.createContext({
    profile: 'transform', grant: opts.grant ?? grant, scope: opts.scope,
    expression: c.artifact, traceId: 't', tenantId: 't-1',
  });
  assert.equal(ctx.ok, true);
  assert.ok(ctx.ok);
  opts.engine.evaluateSync(c.artifact, ctx.value);
  assert.ok(ctx.value.trace);
  return { events: ctx.value.trace.events, artifact: c.artifact };
}

const of = (events: readonly TraceEvent[], kind: TraceEvent['kind']) => events.filter(e => e.kind === kind);

test('read.type 取实际读回值的值档，不再恒 unknown（§13.1 可记录节点类型）', () => {
  const { engine, scope } = makeEngine();
  const { events } = run('page.user.age', { engine, scope });
  const reads = of(events, 'read');
  assert.equal(reads.length, 1);
  const r = reads[0];
  assert.ok(r.kind === 'read');
  assert.deepEqual(r.type, { kind: 'primitive', name: 'number' });

  // 四种值档各一条，证明映射不是"换个常量"而是真按值分支
  for (const [src, want] of [
    ['page.user.name', { kind: 'primitive', name: 'string' }],
    ['page.user.ok', { kind: 'primitive', name: 'boolean' }],
    ['page.user.nil', { kind: 'primitive', name: 'null' }],
    ['page.rows', { kind: 'array', element: { kind: 'unknown' } }],
    ['page.o', { kind: 'object', properties: {} }],
  ] as const) {
    const ev = of(run(src, { engine, scope }).events, 'read')[0];
    assert.ok(ev.kind === 'read');
    assert.deepEqual(ev.type, want, src);
  }
  // 正对照：缺值腿仍恒 primitive/undefined（与 ok 腿口径不同，不得被一并改成值档）
  const miss = of(run('page.user.absent', { engine, scope }).events, 'read')[0];
  assert.ok(miss.kind === 'read');
  assert.deepEqual(miss.type, { kind: 'primitive', name: 'undefined' });
});

test('call/eval 的 elapsedMs 接注入时钟：函数内推进假时钟即读到非零耗时', () => {
  let now = 0;
  const tick: FunctionDefinition = {
    name: 'tick', version: '1.0.0', description: 'advance fake clock', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: false, async: false, trust: 'platform',
    allowedProfiles: ['transform'], requiredCapabilities: [], cost: 1,
    execute: () => { now += 7; return 1; },
  };
  const { engine, scope } = makeEngine([tick], () => now);
  const { events } = run('tick()', { engine, scope });
  const call = of(events, 'call')[0];
  assert.ok(call.kind === 'call');
  assert.equal(call.elapsedMs, 7);
  const callNodeEval = of(events, 'eval').find(e => e.kind === 'eval' && e.node === 'Call');
  assert.ok(callNodeEval && callNodeEval.kind === 'eval');
  // eval 臂区间包含 call 臂区间（同一只钟、同一基线），故不小于
  assert.ok(callNodeEval.elapsedMs >= call.elapsedMs);

  // 正对照：时钟冻结时逐条为 0 是真实读数（同步纯表达式落在同一毫秒内），不是缺值
  const frozen = makeEngine([tick], () => 0);
  const ev2 = of(run('tick()', { engine: frozen.engine, scope: frozen.scope }).events, 'call')[0];
  assert.ok(ev2.kind === 'call');
  assert.equal(ev2.elapsedMs, 0);
});

test('deny.rule 是判定层标识，与 code 不同源（§13.1 按规则聚合授权命中）', () => {
  const { engine, scope } = makeEngine();
  // 命名空间层：secret 在策略白名单内但不在 grant.namespaces 内
  const ns = of(run('secret.x', { engine, scope }).events, 'deny')[0];
  assert.ok(ns.kind === 'deny');
  assert.equal(ns.code, 'ACCESS_DENIED');
  assert.equal(ns.rule, 'namespace');
  assert.notEqual(ns.rule, ns.code);

  // 字段级 pattern 层：page.other 不在任何 allowedProperties 的 pattern 内
  const pp = of(run('page.other', { engine, scope }).events, 'deny')[0];
  assert.ok(pp.kind === 'deny');
  assert.equal(pp.code, 'ACCESS_DENIED');
  assert.equal(pp.rule, 'property-path');

  // 函数层：策略放行但 grant.functions 不含该函数
  const fnGrant: CapabilityGrant = { ...grant, functions: fns.filter(n => n !== 'round') };
  const fn = of(run('round(1.5)', { engine, scope, grant: fnGrant }).events, 'deny')[0];
  assert.ok(fn.kind === 'deny');
  assert.equal(fn.rule, 'function');

  // 危险键层：Provider 以 UNSAFE_PROPERTY 拒绝读取
  const dangerous = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'error', code: 'UNSAFE_PROPERTY' }),
    version: () => 1,
  });
  const dk = makeEngine([], undefined, dangerous);
  const d = of(run('page.o.a', { engine: dk.engine, scope: dk.scope }).events, 'deny')[0];
  assert.ok(d.kind === 'deny');
  assert.equal(d.code, 'UNSAFE_PROPERTY');
  assert.equal(d.rule, 'dangerous-key');
});

test('callback.lambdaOf 指宿主 Call 节点，与 nodeId（箭头本体）不同源', () => {
  const { engine, scope } = makeEngine();
  const { events, artifact } = run('map(page.rows, r => r.age)', { engine, scope });
  const cbs = of(events, 'callback');
  assert.equal(cbs.length, 2);                       // 两个元素各一次回调
  const nodes = [...preorder(artifact.ast)];
  const callNode = nodes.find(n => n.kind === 'Call');
  const arrowNode = nodes.find(n => n.kind === 'ArrowFunction');
  assert.ok(callNode && arrowNode);
  for (const cb of cbs) {
    assert.ok(cb.kind === 'callback');
    assert.equal(cb.nodeId, arrowNode.id);
    assert.equal(cb.lambdaOf, callNode.id);
    assert.notEqual(cb.lambdaOf, cb.nodeId);         // 恒等即该字段不携带信息
  }
  assert.deepEqual(cbs.map(c => c.kind === 'callback' ? c.index : -1), [0, 1]);
});
