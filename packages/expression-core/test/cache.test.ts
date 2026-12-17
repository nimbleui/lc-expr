/**
 * 第三阶段批 2：三类缓存（§8.4 / §4.5.2 / §4.5.3，T2-CACHE-01~06 义务面）。
 * 覆盖：编译/Parse/结果三键构成与命中观测、纯度准入、租户隔离、版本复核、
 * 授权面分片（安全靶）、LRU 共享上限与在飞 pin、missing provisional 不缓存、
 * dynamic 依赖整腿排除、stats 对账、装配拒绝、dispose 释放。
 * 键构成机器判（T2-CACHE-05）：编译键逐项覆盖绑定八项——单变任一成分键必变；
 * Parse 键刻意不含 runtimeVersion（反向断言）；旧版本产物走 VERSION_MISMATCH 不静默复用。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExpressionEngine, snapshotProvider, lazyProvider, createRegistryBuilder,
  compileCacheKey, parseCacheKey, resultCacheKey, grantAuthFingerprint, EngineConfigError, serializeAst,
} from '@lowcode-expr/core';
import type { CapabilityGrant, CompiledExpression, FunctionDefinition, ScopeProvider, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);
const policy = {
  tenantId: 't-c', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page', 'form'],
  allowedFunctions: fns,
  allowedProperties: [
    { namespace: 'page', pathPattern: '**', access: 'read' as const },
    { namespace: 'form', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-c', profile: 'transform',
  namespaces: ['page', 'form'], functions: fns, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};

function scope(values: Record<string, unknown> = { a: 1, b: 2 }, version = 1) {
  return snapshotProvider({ values: { page: values, form: {} }, versions: { page: version, form: version } });
}
function engineWith(sc: ScopeProvider = scope(), opts: Record<string, unknown> = {}) {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope: sc, ...opts });
}
function ctxFor(engine: ReturnType<typeof engineWith>, sc: ScopeProvider, artifact: CompiledExpression, g: CapabilityGrant = grant) {
  const r = engine.createContext({ profile: 'transform', grant: g, scope: sc, expression: artifact, traceId: 't-c', tenantId: 't-c' });
  assert.equal(r.ok, true);
  return r.value;
}

// ---------- 编译缓存与 Parse 缓存 ----------

test('编译缓存命中：同源二编译整份返回，compileCount 只计真编译（对账等式）', () => {
  const engine = engineWith();
  const c1 = engine.compile('page.a + page.b', { profile: 'transform' });
  const c2 = engine.compile('page.a + page.b', { profile: 'transform' });
  assert.equal(c1.success, true);
  assert.equal(c2.cacheHit, 'compile');
  assert.equal(c2.artifact, c1.artifact); // 同一产物对象（缓存复用本体）
  const s = engine.stats();
  assert.equal(s.compileCount, 1);
  assert.equal(s.cacheHits, 1);
  assert.equal(s.cacheMisses, 1);
  assert.equal(s.cacheSize, 1);
});

test('Parse 命中：同源不同 expectedType → 编译键不同、Parse 键相同 → cacheHit=parse', () => {
  const engine = engineWith();
  // 用字面量算式（静态可定 number）：page.a 无 Schema 推 number|string，expectedType=number 会编译期拒绝
  const c1 = engine.compile('1 + 1', { profile: 'transform' });
  const c2 = engine.compile('1 + 1', { profile: 'transform', expectedType: { kind: 'primitive', name: 'number' } });
  assert.equal(c1.cacheHit, 'none');
  assert.equal(c2.success, true);
  assert.equal(c2.cacheHit, 'parse');
  assert.equal(engine.stats().compileCount, 2); // parse 命中仍真编译（analyze+装配）
});

test('validate/analyze 复用缓存但不计 hits/misses（计数口径只覆盖 compile 入口）', () => {
  const engine = engineWith();
  engine.compile('page.a', { profile: 'transform' });
  const before = engine.stats();
  engine.validate('page.a', { profile: 'transform' });
  engine.analyze('page.a', { profile: 'transform' });
  const after = engine.stats();
  assert.equal(after.cacheHits, before.cacheHits);
  assert.equal(after.cacheMisses, before.cacheMisses);
});

// ---------- T2-CACHE-05：键构成机器判 + 语义版本单变 ----------

const KEY_PARTS = {
  sourceHash: 'h', languageVersion: '1.0', compilerVersion: '1.3.0', runtimeVersion: '1.2.0',
  profile: 'transform' as const, registryFingerprint: 'rf', policyFingerprint: 'pf', contextFingerprint: 'cf',
};

test('T2-CACHE-05 键构成：编译键逐项覆盖绑定八项——单变任一成分键必变', () => {
  const base = compileCacheKey(KEY_PARTS);
  const mutations: Record<string, unknown>[] = [
    { sourceHash: 'h2' }, { languageVersion: '2.0' }, { compilerVersion: '9.9.9' },
    { runtimeVersion: '9.9.9' }, { profile: 'condition' }, { registryFingerprint: 'rf2' },
    { policyFingerprint: 'pf2' }, { contextFingerprint: 'cf2' },
  ];
  for (const m of mutations) {
    assert.notEqual(compileCacheKey({ ...KEY_PARTS, ...m }), base, JSON.stringify(m));
  }
  // 追加成分：expectedType 单变亦必变（防跨约束复用）；expressionId 不入键（命中侧身份检查承担）
  assert.notEqual(compileCacheKey({ ...KEY_PARTS, expectedType: { kind: 'primitive', name: 'number' } }), base);
});

test('显式 expressionId 身份检查：异 id 按 miss 且不覆写槽位，同 id 命中', () => {
  const engine = engineWith();
  // 自动 id 编译写入槽位（显式 id 编译不写入——单槽位留给自动 id 共享）
  const c1 = engine.compile('1 + 1', { profile: 'transform' });
  assert.equal(c1.cacheHit, 'none');
  const autoId = c1.artifact!.expressionId;
  // 显式异 id：编译 miss（身份不等），Parse 仍命中；不覆写自动 id 的条目
  const c2 = engine.compile('1 + 1', { profile: 'transform', expressionId: 'e-B' });
  assert.equal(c2.cacheHit, 'parse');
  assert.equal(c2.artifact?.expressionId, 'e-B');
  // 显式同 id（等于槽位产物的 id）：命中
  const c3 = engine.compile('1 + 1', { profile: 'transform', expressionId: autoId });
  assert.equal(c3.cacheHit, 'compile');
  assert.equal(c3.artifact?.expressionId, autoId);
  // 自动 id 仍命中（条目未被 c2 挤掉）
  const c4 = engine.compile('1 + 1', { profile: 'transform' });
  assert.equal(c4.cacheHit, 'compile');
});

test('T2-CACHE-05 反向断言：Parse 键不含 runtimeVersion；结果键经编译键传递 runtimeVersion', () => {
  // Parse 键构造器无 runtimeVersion 入参——同参必同键（词法/语法产物与解释器语义无关，L2327）
  assert.equal(parseCacheKey('h', '1.0', '1.1.0', 'transform'), parseCacheKey('h', '1.0', '1.1.0', 'transform'));
  // 编译键含 runtimeVersion：单变即异键（上条已断言）；结果键以编译键为第一成分，随之失效
  const ck1 = compileCacheKey(KEY_PARTS);
  const ck2 = compileCacheKey({ ...KEY_PARTS, runtimeVersion: '9.9.9' });
  const dv = [{ namespace: 'page', path: ['a'], version: 1 }];
  const auth = grantAuthFingerprint(grant);
  assert.notEqual(resultCacheKey(ck1, 't-c', dv, true, auth), resultCacheKey(ck2, 't-c', dv, true, auth));
});

test('T2-CACHE-05 行为腿：旧 runtimeVersion 产物 → VERSION_MISMATCH 不静默复用；Parse 缓存仍命中', () => {
  const engine = engineWith();
  const c1 = engine.compile('1 + 1', { profile: 'transform' });
  assert.ok(c1.artifact);
  if (!c1.artifact) return;
  const stale: CompiledExpression = { ...c1.artifact, runtimeVersion: '9.9.9' };
  const ctx = ctxFor(engine, scope(), stale);
  const r = engine.evaluateSync(stale, ctx);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'VERSION_MISMATCH');
  const loaded = engine.loadArtifact(JSON.parse(JSON.stringify({ ...stale, ast: serializeAst(c1.artifact.ast) })));
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.equal(loaded.error.code, 'VERSION_MISMATCH');
  // 反向：Parse 缓存不受语义版本影响——换 expectedType 再编译仍 parse 命中
  const c2 = engine.compile('1 + 1', { profile: 'transform', expectedType: { kind: 'primitive', name: 'number' } });
  assert.equal(c2.cacheHit, 'parse');
});

// ---------- 结果缓存 ----------

test('结果命中：pure 表达式二求值 → cacheHit=result、steps=0、Trace 空事件集（L2194 豁免）', () => {
  const sc = scope();
  const engine = engineWith(sc);
  const c = engine.compile('page.a + page.b', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const r1 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact));
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.value, 3);
  const ctx2 = ctxFor(engine, sc, c.artifact);
  const r2 = engine.evaluateSync(c.artifact, ctx2);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.value, 3);
  assert.equal(ctx2.trace?.stats.cacheHit, 'result');
  assert.equal(ctx2.trace?.stats.steps, 0);
  assert.deepEqual(ctx2.trace?.events, []);
  assert.equal(ctx2.trace?.truncated, false);
  const s = engine.stats();
  assert.equal(s.cacheHits, 1); // 结果命中一次（编译只一次，无编译命中）
  assert.equal(s.cacheMisses, 2); // 编译 miss 1 + 结果 miss 1
});

test('pure=false 不入结果缓存：impure 函数两求值各自真执行（L2328 准入）', () => {
  let n = 0;
  const counter: FunctionDefinition = {
    name: 'counter', version: '1.0.0', description: 'impure stub', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: false, async: false, trust: 'builtin',
    allowedProfiles: ['transform', 'pure-sync', 'condition', 'template', 'validator'],
    requiredCapabilities: [], cost: 1,
    execute: () => ++n,
  };
  const builder = createRegistryBuilder();
  for (const f of [...registry.definitions, counter]) assert.equal(builder.register(f).ok, true);
  const reg = builder.buildSnapshot();
  const sc = scope();
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry: reg,
    policy: { ...policy, allowedFunctions: reg.definitions.map(d => d.name) }, scope: sc,
  });
  const c = engine.compile('counter()', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  assert.equal(c.artifact.pure, false);
  const g = { ...grant, functions: reg.definitions.map(d => d.name) };
  const r1 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  const r2 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  assert.equal(r1.ok && r1.value, 1);
  assert.equal(r2.ok && r2.value, 2);
});

test('跨租户不共享：结果键含 tenantId；两租户引擎各自真执行（§7.7）', () => {
  const ck = compileCacheKey(KEY_PARTS);
  const dv = [{ namespace: 'page', path: ['a'], version: 1 }];
  const auth = grantAuthFingerprint(grant);
  assert.notEqual(resultCacheKey(ck, 't-A', dv, true, auth), resultCacheKey(ck, 't-B', dv, true, auth));
  // 行为腿：两个租户引擎同源码同数据，第二个引擎的首次求值仍是真执行（无共享载体）
  const mk = (tenant: string) => createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, tenantId: tenant }, scope: scope(),
  });
  const e1 = mk('t-A'); const e2 = mk('t-B');
  const src = 'page.a + page.b';
  const c1 = e1.compile(src, { profile: 'transform' });
  const c2 = e2.compile(src, { profile: 'transform' });
  assert.ok(c1.artifact); assert.ok(c2.artifact);
  if (!c1.artifact || !c2.artifact) return;
  const g2 = { ...grant, tenantId: 't-B' };
  const ctx2 = e2.createContext({ profile: 'transform', grant: g2, scope: scope(), expression: c2.artifact, traceId: 't', tenantId: 't-B' });
  assert.equal(ctx2.ok, true);
  if (!ctx2.ok) return;
  const g1 = { ...grant, tenantId: 't-A' };
  const ctx1 = e1.createContext({ profile: 'transform', grant: g1, scope: scope(), expression: c1.artifact, traceId: 't', tenantId: 't-A' });
  assert.equal(ctx1.ok, true);
  if (!ctx1.ok) return;
  e1.evaluateSync(c1.artifact, ctx1.value);
  const r2 = e2.evaluateSync(c2.artifact, ctx2.value);
  assert.equal(ctx2.value.trace?.stats.cacheHit, 'none');
  assert.equal(r2.ok, true);
});

test('版本复核：依赖版本推进 → 命中前复核失败按 miss 重算（L917）', () => {
  let ver = 1; let val = 10;
  const sc: ScopeProvider = lazyProvider({
    namespaces: ['page'],
    read: (ns, path) => (ns === 'page' && path[0] === 'a' ? { status: 'ok', value: val } : { status: 'missing' }),
    schema: () => undefined,
    version: () => ver,
  });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedNamespaces: ['page'] }, scope: sc,
  });
  const c = engine.compile('page.a + 1', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const g = { ...grant, namespaces: ['page'] };
  const r1 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  assert.equal(r1.ok && r1.value, 11);
  ver = 2; val = 20; // 写侧先推进版本（§8.3 规则 1）
  const ctx2 = ctxFor(engine, sc, c.artifact, g);
  const r2 = engine.evaluateSync(c.artifact, ctx2);
  assert.equal(r2.ok && r2.value, 21);
  assert.equal(ctx2.trace?.stats.cacheHit, 'none');
});

test('version undefined → 结果缓存整腿跳过：两次都真执行（不可复核即不缓存）', () => {
  const sc: ScopeProvider = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'ok', value: 5 }),
    schema: () => undefined,
    version: () => undefined,
  });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedNamespaces: ['page'] }, scope: sc,
  });
  const c = engine.compile('page.a + 1', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const g = { ...grant, namespaces: ['page'] };
  const ctx1 = ctxFor(engine, sc, c.artifact, g);
  const ctx2 = ctxFor(engine, sc, c.artifact, g);
  engine.evaluateSync(c.artifact, ctx1);
  engine.evaluateSync(c.artifact, ctx2);
  assert.ok(ctx1.trace!.stats.steps > 0);
  assert.ok(ctx2.trace!.stats.steps > 0);
  assert.equal(ctx2.trace?.stats.cacheHit, 'none');
  assert.equal(engine.stats().cacheMisses, 1); // 只有编译 miss，结果查询未发起
});

test('版本复核独立靶：查询与命中之间版本漂移 → 复核失败按 miss（L917，键组成掩盖不了的窗口）', () => {
  // 漂移型 Provider：version 前 4 次调用返回 1，第 5 次起返回 2。
  // 调用序号：compile 纯度判定=1（analyzer unversioned-scope 检查）；eval1 collect=2、readPath=3；
  // eval2 collect=4（键仍 v1 → 命中条目）、复核=5（漂移 2）。
  // eval2 必须按 miss 真执行——「采集后、复核前」的漂移只有逐条复核能抓（L917 冻结义务独立靶）。
  let calls = 0;
  const sc: ScopeProvider = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'ok', value: 5 }),
    schema: () => undefined,
    version: () => { calls++; return calls < 5 ? 1 : 2; },
  });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedNamespaces: ['page'] }, scope: sc,
  });
  const c = engine.compile('page.a + 1', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const g = { ...grant, namespaces: ['page'] };
  engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  const ctx2 = ctxFor(engine, sc, c.artifact, g);
  const r2 = engine.evaluateSync(c.artifact, ctx2);
  assert.equal(r2.ok && r2.value, 6);
  assert.equal(ctx2.trace?.stats.cacheHit, 'none');
  assert.ok(ctx2.trace!.stats.steps > 0);
});

test('T2-PURE-01⑥ 键归属：结果键含 pure 布尔、不含 purityReasons 全文', () => {
  // 键构造器只收 pure 布尔（签名层无 reasons 参数）；同参必同键——原因串漂移不进键。
  // 行为腿：impure 表达式（reasons 非空）本就不入缓存，改名只会经 registryFingerprint 精确失效，
  // 不存在「原因串变化把 pure 不变的条目整片打挂」的通道（§4.5.2 末条）。
  const ck = compileCacheKey(KEY_PARTS);
  const dv = [{ namespace: 'page', path: ['a'], version: 1 }];
  const auth = grantAuthFingerprint(grant);
  assert.equal(resultCacheKey(ck, 't-c', dv, true, auth), resultCacheKey(ck, 't-c', dv, true, auth));
  assert.notEqual(resultCacheKey(ck, 't-c', dv, true, auth), resultCacheKey(ck, 't-c', dv, false, auth));
});

test('授权面分片（安全靶）：窄授权 grant 不得命中宽授权缓存的结果', () => {
  const sc = scope({ secret: 42 });
  const engine = engineWith(sc);
  const c = engine.compile('page.secret + 1', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const wide = grant;
  const narrow: CapabilityGrant = { ...grant, propertyRules: [{ namespace: 'page', pathPattern: 'public', access: 'read' }] };
  // 窄授权先跑：ACCESS_DENIED（失败不缓存）
  const r0 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, narrow));
  assert.equal(r0.ok, false);
  if (!r0.ok) assert.equal(r0.error.code, 'ACCESS_DENIED');
  // 宽授权跑：ok 并缓存
  const r1 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, wide));
  assert.equal(r1.ok && r1.value, 43);
  // 窄授权再跑：授权面指纹不同 → 不得命中 → 仍 ACCESS_DENIED（缓存不绕过 Capability）
  const r2 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, narrow));
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error.code, 'ACCESS_DENIED');
});

test('dynamic 依赖表达式不入结果缓存（计算键 ⇒ dynamic-path 不纯，pure 闸蕴含）', () => {
  const sc = scope({ obj: { x: 7 }, k: 'x' });
  const engine = engineWith(sc);
  const c = engine.compile('page.obj[page.k]', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  assert.ok(c.artifact.dependencies.some(d => d.dynamic));
  assert.equal(c.artifact.pure, false); // dynamic-path 不纯码（§4.5.3 第三行）
  const ctx1 = ctxFor(engine, sc, c.artifact);
  const ctx2 = ctxFor(engine, sc, c.artifact);
  const r1 = engine.evaluateSync(c.artifact, ctx1);
  const r2 = engine.evaluateSync(c.artifact, ctx2);
  assert.equal(r1.ok && r1.value, 7);
  assert.equal(r2.ok && r2.value, 7);
  assert.equal(ctx2.trace?.stats.cacheHit, 'none');
  assert.ok(ctx2.trace!.stats.steps > 0);
});

test('missing provisional 不缓存：首读 missing 的 ok 结果不写入，补数后同版本仍重算', () => {
  let supplied = false;
  const sc: ScopeProvider = lazyProvider({
    namespaces: ['page'],
    read: (ns, path) => (supplied && ns === 'page' && path[0] === 'a' ? { status: 'ok', value: 9 } : { status: 'missing' }),
    schema: () => undefined,
    version: () => 1,
  });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedNamespaces: ['page'] }, scope: sc,
  });
  const c = engine.compile('page.a', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const g = { ...grant, namespaces: ['page'] };
  const r1 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  assert.equal(r1.ok && r1.value, undefined); // missing 折叠 undefined（渐进式）
  supplied = true; // 宿主补数但版本未推进（违约形态）——缓存侧仍不得交旧 provisional 值
  const r2 = engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact, g));
  assert.equal(r2.ok && r2.value, 9);
});

test('缓存命中不豁免取消：signal 已 aborted → CANCELLED（控制点 2 前置）', () => {
  const sc = scope();
  const engine = engineWith(sc);
  const c = engine.compile('page.a + page.b', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact)); // 暖缓存
  const ac = new AbortController();
  ac.abort();
  const ctx = engine.createContext({ profile: 'transform', grant, scope: sc, expression: c.artifact, traceId: 't', tenantId: 't-c', signal: ac.signal });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'CANCELLED');
});

// ---------- LRU 上限 / 在飞 pin / 装配 / dispose ----------

test('LRU 共享上限：maxCacheEntries=2 时三表达式编译+求值后 cacheSize≤2，最旧条目被淘汰', () => {
  const sc = scope();
  const engine = engineWith(sc, { maxCacheEntries: 2 });
  const srcs = ['page.a + 1', 'page.a + 2', 'page.a + 3'];
  const artifacts = srcs.map(s => {
    const c = engine.compile(s, { profile: 'transform' });
    assert.ok(c.artifact);
    return c.artifact!;
  });
  for (const a of artifacts) engine.evaluateSync(a, ctxFor(engine, sc, a));
  assert.ok(engine.stats().cacheSize <= 2);
  // 最旧的第一个结果条目已被淘汰：再求值是真执行（cacheHit=none）
  const ctx = ctxFor(engine, sc, artifacts[0]);
  engine.evaluateSync(artifacts[0], ctx);
  assert.equal(ctx.trace?.stats.cacheHit, 'none');
});

test('在飞 pin：异步执行期间编译缓存条目不被淘汰（§8.4 禁令）', async () => {
  let resolveFn: ((v: number) => void) | undefined;
  const slow: FunctionDefinition = {
    name: 'slow', version: '1.0.0', description: 'manual async', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: false, async: true, trust: 'platform',
    allowedProfiles: ['async-read'], requiredCapabilities: [], cost: 1,
    execute: () => new Promise<number>(r => { resolveFn = r; }),
  };
  const builder = createRegistryBuilder();
  for (const f of [...registry.definitions, slow]) assert.equal(builder.register(f).ok, true);
  const reg = builder.buildSnapshot();
  const sc = snapshotProvider({ values: { page: {}, form: {} }, versions: { page: 1, form: 1 } });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry: reg,
    policy: { ...policy, allowedFunctions: reg.definitions.map(d => d.name) },
    scope: sc, maxCacheEntries: 1,
  });
  const c = engine.compile('slow()', { profile: 'async-read' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  const g: CapabilityGrant = { ...grant, profile: 'async-read', functions: reg.definitions.map(d => d.name) };
  const ctx = engine.createContext({ profile: 'async-read', grant: g, scope: sc, expression: c.artifact, traceId: 't', tenantId: 't-c' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const pending = engine.evaluateAsync(c.artifact, ctx.value);
  await new Promise(r => setTimeout(r, 10)); // 确保进入在飞状态
  // 在飞期间写入其他条目触发淘汰——pin 住的编译条目必须存活
  engine.compile('page.a + 1', { profile: 'transform' });
  engine.compile('page.a + 2', { profile: 'transform' });
  const again = engine.compile('slow()', { profile: 'async-read' });
  assert.equal(again.cacheHit, 'compile'); // 条目未被淘汰
  resolveFn!(5);
  const r = await pending;
  assert.equal(r.ok && r.value, 5);
  // unpin 后同键可被淘汰：再写两条把 slow 条目挤掉
  engine.compile('page.a + 3', { profile: 'transform' });
  engine.compile('page.a + 4', { profile: 'transform' });
  const third = engine.compile('slow()', { profile: 'async-read' });
  assert.notEqual(third.cacheHit, 'compile');
});

test('装配拒绝：maxCacheEntries 超基线/非正整数 → EngineConfigError limits-relaxed（不静默 clamp）', () => {
  for (const bad of [10001, 0, -1, 1.5]) {
    assert.throws(
      () => engineWith(scope(), { maxCacheEntries: bad }),
      (e: unknown) => e instanceof EngineConfigError && e.reason === 'limits-relaxed' && e.field === 'maxCacheEntries',
      String(bad),
    );
  }
});

test('dispose 释放缓存：cacheSize 归零（生命周期）', () => {
  const sc = scope();
  const engine = engineWith(sc);
  const c = engine.compile('page.a + page.b', { profile: 'transform' });
  assert.ok(c.artifact);
  if (!c.artifact) return;
  engine.evaluateSync(c.artifact, ctxFor(engine, sc, c.artifact));
  assert.ok(engine.stats().cacheSize > 0);
  engine.dispose();
  assert.equal(engine.stats().cacheSize, 0);
});

test('失败编译不缓存：错误源码二编译仍走真解析（诊断序列不漂移）', () => {
  const engine = engineWith();
  const c1 = engine.compile('page.a +', { profile: 'transform' });
  const c2 = engine.compile('page.a +', { profile: 'transform' });
  assert.equal(c1.success, false);
  assert.equal(c2.success, false);
  assert.equal(c2.cacheHit, 'none');
  assert.deepEqual(c2.diagnostics.map(d => d.code), c1.diagnostics.map(d => d.code));
});