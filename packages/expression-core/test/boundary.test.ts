/**
 * 词法/解析/规模预算边界与剩余可达错误码（T2-EXEC / §4.2.6 / §4.4.2④ / 附录 E 覆盖补全）。
 * 规模预算两条轴都在此收口：① 编译面的产物尺度自检（§4.4.2 第 ④ 项前移，F-83）——
 * 与加载侧同尺，杜绝"compile 通过、自己的产物被 loadArtifact 拒绝"；
 * ② 模板槽重入词法的累计 Token 额度（§4.2.6「Token 总数」是全局尺，不是每槽一份）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider, lazyProvider, serializeAst } from '@lowcode-expr/core';
import type { CapabilityGrant, FunctionDefinition } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);
const policy = {
  tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page'],
  allowedFunctions: [...fns, 'condOnly', 'throwing'],
  allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-1', profile: 'transform',
  namespaces: ['page'], functions: policy.allowedFunctions, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};

function engineWith(limits?: Record<string, number>, extra: FunctionDefinition[] = [], scope = snapshotProvider({ values: { page: {} }, versions: { page: 1 } })) {
  let builder = registerStandardFunctions();
  for (const f of extra) {
    const r = builder.register(f);
    assert.equal(r.ok, true);
  }
  return createExpressionEngine({ languageVersion: '1.0', registry: builder.buildSnapshot(), policy, scope, limits });
}

test('LEX_TOKEN_LIMIT：maxTokenCount N+1 拒绝', () => {
  const engine = engineWith({ maxTokenCount: 2 });
  const c = engine.compile('1 + 2', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'LEX_TOKEN_LIMIT');
});

test('LEX_TOKEN_LIMIT：单字符串超 maxStringLength', () => {
  const engine = engineWith({ maxStringLength: 3 });
  const c = engine.compile("'abcd'", { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'LEX_TOKEN_LIMIT');
});

test('PARSE_UNEXPECTED_TOKEN：表达式后多余 Token', () => {
  const engine = engineWith();
  const c = engine.compile('1 2', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'PARSE_UNEXPECTED_TOKEN');
});

test('PARSE_DEPTH_LIMIT：解析递归超限（span 归 whole）', () => {
  const engine = engineWith({ maxDepth: 2 });
  const c = engine.compile('(((1)))', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'PARSE_DEPTH_LIMIT');
});

test('SEM_SOURCE_TOO_LARGE：源码超长（span 归 whole）', () => {
  const engine = engineWith({ maxSourceLength: 3 });
  const c = engine.compile('1 + 2', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'SEM_SOURCE_TOO_LARGE');
});

test('PROFILE_NOT_ALLOWED：函数 Profile 白名单编译期拒绝', () => {
  const condOnly: FunctionDefinition = {
    name: 'condOnly', version: '1.0.0', description: 'condition only', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'boolean' },
    pure: true, async: false, trust: 'builtin',
    allowedProfiles: ['condition'], requiredCapabilities: [], cost: 1,
    execute: () => true,
  };
  const engine = engineWith(undefined, [condOnly]);
  const c = engine.compile('condOnly()', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'PROFILE_NOT_ALLOWED');
});

test('CONTEXT_TOO_LARGE：snapshot 超 maxSnapshotBytes 装配期拒绝', () => {
  const rawSnapshot = { values: { page: { big: 'x'.repeat(100) } }, versions: { page: 1 } };
  const scope = snapshotProvider(rawSnapshot);
  const engine = engineWith({ maxSnapshotBytes: 10 }, [], scope);
  const c = engine.compile('1', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope: rawSnapshot, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, false);
  if (!ctx.ok) {
    assert.equal(ctx.error.code, 'CONTEXT_TOO_LARGE');
    assert.equal(ctx.error.span, undefined);
  }
});

test('RUNTIME_ERROR：Provider error 与宿主函数抛出', () => {
  const scope = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'error', code: 'RUNTIME_ERROR' }),
    version: () => 1,
  });
  const engine = engineWith(undefined, [], scope);
  const c = engine.compile('page.x', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'RUNTIME_ERROR');

  const throwing: FunctionDefinition = {
    name: 'throwing', version: '1.0.0', description: 'throws', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: true, async: false, trust: 'builtin',
    allowedProfiles: ['transform'], requiredCapabilities: [], cost: 1,
    execute: () => { throw new Error('host failure'); },
  };
  const e2 = engineWith(undefined, [throwing]);
  const c2 = e2.compile('throwing()', { profile: 'transform' });
  assert.equal(c2.success, true);
  if (!c2.artifact) return;
  const scope2 = snapshotProvider({ values: { page: {} }, versions: { page: 1 } });
  const ctx2 = e2.createContext({ profile: 'transform', grant, scope: scope2, expression: c2.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx2.ok, true);
  if (!ctx2.ok) return;
  const r2 = e2.evaluateSync(c2.artifact, ctx2.value);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error.code, 'RUNTIME_ERROR');
});

test('深度预算：求值深度超限 → EXECUTION_LIMIT', () => {
  const engine = engineWith({ maxDepth: 2 });
  const c = engine.compile('1 + (2 + (3 + 4))', { profile: 'transform' });
  // 解析深度可能先拒；若编译通过则执行期深度判定
  if (!c.success) {
    assert.equal(c.diagnostics[0].code, 'PARSE_DEPTH_LIMIT');
    return;
  }
  if (!c.artifact) return;
  const scope = snapshotProvider({ values: { page: {} }, versions: { page: 1 } });
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'EXECUTION_LIMIT');
});

// ---------- 编译面产物尺度自检（§4.4.2 第 ④ 项前移，F-83） ----------

/**
 * 构造 `page.o` 后接 N 段 `.a` 的成员链源码。
 * 选这条形态做深度轴样本的原因：Parser 的成员下钻是 `parsePostfix` 的循环而非递归，
 * 所以 §4.2.6 的 maxDepth 递归闸门（PARSE_DEPTH_LIMIT）在这条链上永不触发，
 * 但 §4.4.3 口径下的 astDepth 随段数线性增长（实测 101 段 → 深度 102 > transform 基线 64），
 * 于是修复前会出现"compile 成功、同一产物的 loadArtifact 被 §4.4.2④ 拒绝"的自相矛盾。
 *
 * @param segments `.a` 的段数，节点数 = segments + 2、深度 = segments + 1
 */
function memberChain(segments: number): string {
  return 'page.o' + '.a'.repeat(segments);
}

/** 编译面尺度诊断的载体断言：码/阶段/params/无 span 四者与 §4.4.2④、附录 E 的冻结行一致。 */
function assertArtifactInvalid(diagnostics: readonly { code: string; severity: string; phase: string; params?: Record<string, unknown>; span?: unknown }[]) {
  const errs = diagnostics.filter(d => d.severity === 'error');
  assert.equal(errs.length, 1, `error diagnostics: ${errs.map(d => d.code).join(',')}`);
  assert.equal(errs[0].code, 'ARTIFACT_INVALID');
  assert.equal(errs[0].phase, 'artifact');
  assert.equal(errs[0].params?.field, 'ast');
  assert.equal(errs[0].span, undefined, '附录 E 把 ARTIFACT_INVALID 的 span 归属冻结为 none');
}

test('ARTIFACT_INVALID：深成员链在编译面即拒，不再产出加载侧必拒的产物', () => {
  const engine = engineWith();
  const c = engine.compile(memberChain(101), { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.artifact, null);
  assertArtifactInvalid(c.diagnostics);
});

test('ARTIFACT_INVALID：maxAstNodes 轴单独越界（浅而多的数组字面量）', () => {
  const source = '[' + '1,'.repeat(19) + '1]'; // 节点 21、深度 2、Token 41 —— 只有节点数这一条轴越界
  const rejected = engineWith({ maxAstNodes: 12 }).compile(source, { profile: 'transform' });
  assert.equal(rejected.success, false);
  assertArtifactInvalid(rejected.diagnostics);
  // 差分正向对照：只抬 maxAstNodes，同一源码即通过，证明拦下它的是节点尺而非深度/Token/源码长度尺
  const accepted = engineWith({ maxAstNodes: 25 }).compile(source, { profile: 'transform' });
  assert.equal(accepted.success, true, accepted.diagnostics.map(d => d.code).join(','));
});

test('规模预算蕴含式：编译面用引擎级 limits，凡放行的产物必过 §4.4.2④ 的加载尺', () => {
  // transform 基线 maxDepth 64 / maxAstNodes 1024：60 段链深度 61、节点 62，两条轴都在额度内
  const engine = engineWith();
  const c = engine.compile(memberChain(60), { profile: 'transform' });
  assert.equal(c.success, true, c.diagnostics.map(d => d.code).join(','));
  if (!c.artifact) return;
  const loaded = engine.loadArtifact(JSON.parse(JSON.stringify({ ...c.artifact, ast: serializeAst(c.artifact.ast) })));
  assert.equal(loaded.ok, true, loaded.ok ? '' : `${loaded.error.code}:${JSON.stringify(loaded.error.details)}`);
});

// ---------- 模板槽重入词法的累计 Token 额度（§4.2.6「Token 总数」是全局尺） ----------

/** 8 个 `${page.a}` 槽的模板：外层 lex 只产 2 枚 Token（template + eof），每槽重入 lex 产 4 枚，累计 34。 */
const EIGHT_SLOT_TEMPLATE = '`' + '${page.a}'.repeat(8) + '`';

test('LEX_TOKEN_LIMIT：模板槽的 Token 计入同一条总额度，不按槽各发一份', () => {
  const rejected = engineWith({ maxTokenCount: 30 }).compile(EIGHT_SLOT_TEMPLATE, { profile: 'template' });
  assert.equal(rejected.success, false);
  const errs = rejected.diagnostics.filter(d => d.severity === 'error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].code, 'LEX_TOKEN_LIMIT');
  assert.equal(errs[0].phase, 'lex', 'codes.ts 把该码的 phases 冻结为 ["lex"]');
  // 附录 E 第 5 列把 LEX_TOKEN_LIMIT 的 span 归属定为 token，即触发超限的那个模板 Token 整体
  assert.equal(errs[0].span?.start.offset, 0);
  assert.equal(errs[0].span?.end.offset, EIGHT_SLOT_TEMPLATE.length);
  // 差分正向对照 1：额度放到 40（>34）同一源码通过 → 拦下它的是累计尺，不是模板语法或槽数上限
  const accepted = engineWith({ maxTokenCount: 40 }).compile(EIGHT_SLOT_TEMPLATE, { profile: 'template' });
  assert.equal(accepted.success, true, accepted.diagnostics.map(d => d.code).join(','));
  // 差分正向对照 2：额度 30 下 2 槽（累计 10）通过 → 闸门不是"有槽就拒"
  const twoSlots = engineWith({ maxTokenCount: 30 }).compile('`${page.a}${page.b}`', { profile: 'template' });
  assert.equal(twoSlots.success, true, twoSlots.diagnostics.map(d => d.code).join(','));
  // N/N+1 边界带：累计 34 = 外层 2 枚（template + eof）+ 8 槽 × 4 枚（实测 lex 逐槽产出 punct/ident/punct/eof）。
  // 这条带同时锁住分母的口径——若计数器从 0 起算（只累计槽内 32 枚），maxTokenCount=33 会被误放行，
  // §4.2.6 的"Token 总数"就又变回"槽内子串长度"那把局部尺
  assert.equal(engineWith({ maxTokenCount: 34 }).compile(EIGHT_SLOT_TEMPLATE, { profile: 'template' }).success, true);
  const atBoundary = engineWith({ maxTokenCount: 33 }).compile(EIGHT_SLOT_TEMPLATE, { profile: 'template' });
  assert.equal(atBoundary.success, false);
  assert.equal(atBoundary.diagnostics.find(d => d.severity === 'error')?.code, 'LEX_TOKEN_LIMIT');
});

test('LEX_TOKEN_LIMIT：累计额度与词法侧单次额度互不替代（外层超长仍由 lex 拦）', () => {
  // maxTokenCount=2 时 `1 + 2` 的外层 Token 流（num, +, num, eof = 4）先被 lex 拦下，
  // 说明解析层的累计器只是补上"跨槽不重复计额度"这一半，没有把词法闸门改成只统计槽内
  const c = engineWith({ maxTokenCount: 2 }).compile('1 + 2', { profile: 'transform' });
  assert.equal(c.success, false);
  assert.equal(c.diagnostics[0].code, 'LEX_TOKEN_LIMIT');
  assert.equal(c.diagnostics[0].phase, 'lex');
});

test('PROFILE 取值域：compile 的非法 profile 走诊断通道，不抛 TypeError 穿越 §5.3 边界', () => {
  const engine = engineWith();
  // 非法值刻意取"看着像 Profile 但不在 §3.4 六值内"的串：类型标注在运行期不构成约束，
  // 漏判时 effectiveLimits 的 PROFILE_BASELINES[profile] 为 undefined，读字段即抛 TypeError
  const c = engine.compile('1 + 2', { profile: 'transform-x' as never });
  assert.equal(c.success, false);
  assert.equal(c.artifact, null);
  assert.equal(c.diagnostics.length, 1);
  assert.equal(c.diagnostics[0].code, 'ARTIFACT_INVALID');
  assert.equal(c.diagnostics[0].phase, 'artifact');
  assert.equal(c.diagnostics[0].params?.field, 'profile');
  assert.equal(c.diagnostics[0].span, undefined);
  // 正对照：同一引擎同一源码，合法 Profile 必须照常成功（挡"恒红"判据）
  assert.equal(engine.compile('1 + 2', { profile: 'transform' }).success, true);
});

test('PROFILE 取值域：validate / analyze 与 compile 共用同一闸门（三入口都不抛）', () => {
  const engine = engineWith();
  const bad = { profile: 'nope' as never };
  const ds = engine.validate('1', bad);
  assert.equal(ds.length, 1);
  assert.equal(ds[0].code, 'ARTIFACT_INVALID');
  const a = engine.analyze('1', bad);
  assert.equal(a.diagnostics[0].code, 'ARTIFACT_INVALID');
  assert.equal(engine.analyze('1', { profile: 'transform' }).diagnostics.length, 0);
});

test('PROFILE 取值域：createContext 的非法 profile 报 CONTEXT_INVALID，且早于 PROFILE_MISMATCH', () => {
  const engine = engineWith();
  const c = engine.compile('1', { profile: 'transform' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform-x' as never, grant, scope: snapshotProvider({ values: { page: {} }, versions: { page: 1 } }), expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, false);
  if (!ctx.ok) {
    // 取值非法先于"与产物不一致"：否则配置笔误会被误诊成绑定漂移
    assert.equal(ctx.error.code, 'CONTEXT_INVALID');
    assert.equal(ctx.error.details?.field, 'profile');
    assert.equal(ctx.error.span, undefined);
  }
  const good = engine.createContext({ profile: 'transform', grant, scope: snapshotProvider({ values: { page: {} }, versions: { page: 1 } }), expression: c.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(good.ok, true);
});