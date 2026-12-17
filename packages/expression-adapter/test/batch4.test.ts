/**
 * 批 4 测试：config/ 定义模型与存储（§14.1）+ functions/ 三类分域与发布治理（§11.5、附录 F）。
 * 冻结不可改、未发布不可调用、回滚是动作、AC-03 继承、租户隔离各带正负对照。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FunctionDefinition, TypeRef } from '@lowcode-expr/core';
import {
  validateExpressionDefinition, isDefinitionStale, planModeMigration, DEFINITION_STATUSES,
  createExpressionStore,
  createBusinessActionRegistry, createFunctionGovernance, DEFINITION_STATUS_PROJECTION,
} from '@lowcode-expr/adapter';
import type { ExpressionDefinition, BusinessActionDefinition, PublishState } from '@lowcode-expr/adapter';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const BOOLEAN: TypeRef = { kind: 'primitive', name: 'boolean' };

function makeDef(overrides: Partial<ExpressionDefinition> = {}): ExpressionDefinition {
  return {
    id: 'expr-1', tenantId: 't1', source: 'page.user.age >= 18', profile: 'condition',
    languageVersion: '1.0.0', schemaVersion: 's1', status: 'draft', enabled: true, owner: 'alice',
    metadata: {},
    ...overrides,
  };
}

function makeFn(overrides: Partial<FunctionDefinition> = {}): FunctionDefinition {
  return {
    name: 'isAdult', version: '1.0.0', description: '是否成年', category: 'business',
    params: [{ name: 'age', type: NUMBER, required: true }],
    returns: BOOLEAN, pure: true, async: false, trust: 'platform',
    allowedProfiles: ['pure-sync', 'condition'], requiredCapabilities: [], cost: 1,
    execute: ([age]) => (age as number) >= 18,
    ...overrides,
  };
}

// ---------- config/definition ----------

test('定义校验：合法定义零诊断；缺 tenantId/非法 profile/非法 status 逐字段拒绝（fail-closed）', () => {
  assert.deepEqual(validateExpressionDefinition(makeDef()), []);
  const noTenant = validateExpressionDefinition(makeDef({ tenantId: '' }));
  assert.equal(noTenant[0].code, 'ARTIFACT_INVALID');
  assert.equal(noTenant[0].params?.field, 'tenantId');
  assert.equal(validateExpressionDefinition(makeDef({ profile: 'sync' as 'condition' }))[0].params?.field, 'profile');
  assert.equal(validateExpressionDefinition(makeDef({ status: 'archived' as 'draft' }))[0].params?.field, 'status');
  assert.equal(validateExpressionDefinition(makeDef({ enabled: 1 as unknown as boolean }))[0].params?.field, 'enabled');
});

test('五值状态枚举封闭（与 §11.5 投影对齐）', () => {
  assert.deepEqual(DEFINITION_STATUSES, ['draft', 'validating', 'published', 'frozen', 'retired']);
});

test('产物过期判定：哈希不等/未记录 → 过期；相等 → 新鲜（fail-closed 取向）', () => {
  assert.equal(isDefinitionStale(makeDef({ metadata: { lastCompiledArtifactHash: 'h1' } }), 'h2'), true);
  assert.equal(isDefinitionStale(makeDef(), 'h2'), true);
  assert.equal(isDefinitionStale(makeDef({ metadata: { lastCompiledArtifactHash: 'h1' } }), 'h1'), false);
});

test('mode 迁移规划只读：映射表逐档 + object/array/value 缺 expectedType 进 gaps（§3.4 L216–224）', () => {
  const report = planModeMigration([
    { id: 'a', mode: 'boolean' },
    { id: 'b', mode: 'async' },
    { id: 'c', mode: 'value', returnType: NUMBER },
    { id: 'd', mode: 'object' },
    { id: 'e', mode: 'weird' as 'value' },
  ]);
  assert.deepEqual(report.migrated.map((m) => [m.id, m.profile]), [['a', 'condition'], ['b', 'async-read'], ['c', 'pure-sync']]);
  assert.deepEqual(report.migrated[2].expectedType, NUMBER);
  assert.deepEqual(report.gaps.map((g) => g.id), ['d', 'e']);
});

// ---------- config/store ----------

test('存储往返 + 租户隔离：跨租户读不可见、状态筛选、id 字典序', () => {
  const store = createExpressionStore(() => 1000);
  assert.equal(store.saveDefinition(makeDef()).ok, true);
  assert.equal(store.saveDefinition(makeDef({ id: 'expr-0', status: 'published' })).ok, true);
  assert.equal(store.saveDefinition(makeDef({ id: 'expr-1', tenantId: 't2' })).ok, true);
  assert.equal(store.getDefinition('t1', 'expr-1')?.source, 'page.user.age >= 18');
  assert.equal(store.getDefinition('t2', 'expr-1')?.tenantId, 't2');
  assert.equal(store.getDefinition('t3', 'expr-1'), undefined);
  assert.deepEqual(store.listDefinitions('t1').map((d) => d.id), ['expr-0', 'expr-1']);
  assert.deepEqual(store.listDefinitions('t1', 'published').map((d) => d.id), ['expr-0']);
});

test('非法定义入库拒绝（校验前置，fail-closed）', () => {
  const store = createExpressionStore();
  const res = store.saveDefinition(makeDef({ tenantId: '' }));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, 'ARTIFACT_INVALID');
});

test('冻结不可改：内容变更拒绝、纯状态迁移放行（§11.5 版本冻结）', () => {
  const store = createExpressionStore();
  store.saveDefinition(makeDef({ status: 'frozen' }));
  const changed = store.saveDefinition(makeDef({ status: 'frozen', source: 'page.x' }));
  assert.equal(changed.ok, false);
  const retired = store.saveDefinition(makeDef({ status: 'retired' }));
  assert.equal(retired.ok, true);
  assert.equal(store.getDefinition('t1', 'expr-1')?.status, 'retired');
});

test('修订追加：递增编号、冻结拒绝、未注册定义拒绝', () => {
  const store = createExpressionStore();
  store.saveDefinition(makeDef());
  assert.deepEqual(store.appendRevision('t1', 'expr-1', 'alice', 'v1'), { ok: true, value: 1 });
  assert.deepEqual(store.appendRevision('t1', 'expr-1', 'bob', 'v2'), { ok: true, value: 2 });
  assert.equal(store.listRevisions('t1', 'expr-1').length, 2);
  assert.equal(store.appendRevision('t1', 'missing', 'a', 's').ok, false);
  store.saveDefinition(makeDef({ id: 'expr-f', status: 'frozen' }));
  assert.equal(store.appendRevision('t1', 'expr-f', 'a', 's').ok, false);
});

test('依赖写入/读取往返；未注册定义拒绝', () => {
  const store = createExpressionStore();
  store.saveDefinition(makeDef());
  const deps = [{ namespace: 'page', path: ['user', 'age'], dynamic: false, access: 'read' as const }];
  assert.equal(store.saveDependencies('t1', 'expr-1', deps).ok, true);
  assert.deepEqual(store.getDependencies('t1', 'expr-1'), deps);
  assert.equal(store.saveDependencies('t1', 'missing', deps).ok, false);
});

test('审计追加与租户过滤；调试快照过期拒返（§13.4）', () => {
  const store = createExpressionStore();
  store.recordAudit({ tenantId: 't1', executionId: 'x1', expressionId: 'e', traceId: 'tr', code: 'EXECUTION_LIMIT', createdAt: 1 });
  store.recordAudit({ tenantId: 't2', executionId: 'x2', expressionId: 'e', traceId: 'tr', code: 'OK', createdAt: 2 });
  assert.equal(store.listAudit('t1').length, 1);
  store.saveDebugSnapshot({ tenantId: 't1', expressionId: 'e', creator: 'alice', expiresAt: 100, payload: { note: 'sanitized' }, createdAt: 1 });
  assert.equal(store.getDebugSnapshot('t1', 'e', 99)?.creator, 'alice');
  assert.equal(store.getDebugSnapshot('t1', 'e', 100), undefined);
  assert.equal(store.getDebugSnapshot('t2', 'e', 50), undefined);
});

// ---------- functions/ 业务动作 ----------

const action: BusinessActionDefinition = {
  name: 'submitApproval', version: '1.0.0', description: '提交审批', owner: 'alice',
  requiredCapabilities: ['write:state'],
  execute: (args) => ({ submitted: args[0] }),
};
const actx = { tenantId: 't1', executionId: 'x1', traceId: 'tr' };

test('业务动作注册/解析；表达式域标签禁入（§6.3.2 分域互斥，负对照）', () => {
  const reg = createBusinessActionRegistry();
  assert.equal(reg.register(action).ok, true);
  assert.equal(reg.resolve('submitApproval')?.name, 'submitApproval');
  for (const cap of ['pure', 'read:form', 'async']) {
    const res = reg.register({ ...action, name: 'bad', requiredCapabilities: [cap as 'write:state'] });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.details?.reason, 'action-capability-domain');
  }
});

test('动作调用：能力逐项判定（缺授 ACCESS_DENIED）、未知动作、宿主抛出归一 RUNTIME_ERROR', async () => {
  const reg = createBusinessActionRegistry();
  reg.register(action);
  const okRes = await reg.invoke('submitApproval', [42], actx, ['write:state']);
  assert.equal(okRes.ok, true);
  if (okRes.ok) assert.deepEqual(okRes.value, { submitted: 42 });
  const denied = await reg.invoke('submitApproval', [42], actx, []);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, 'ACCESS_DENIED');
  const unknown = await reg.invoke('nope', [], actx, []);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.error.code, 'UNKNOWN_FUNCTION');
  reg.register({ ...action, name: 'thrower', requiredCapabilities: [], execute: () => { throw new Error('host secret detail'); } });
  const thrown = await reg.invoke('thrower', [], actx, []);
  assert.equal(thrown.ok, false);
  if (!thrown.ok) {
    assert.equal(thrown.error.code, 'RUNTIME_ERROR');
    assert.equal(thrown.error.message.includes('host secret detail'), false); // 脱敏（§13.2 规则 1）
  }
});

// ---------- functions/ 发布治理 ----------

test('submit 落 draft：未发布不可调用；静态校验复用 Core 判据', () => {
  const gov = createFunctionGovernance('t1', () => 1);
  assert.equal(gov.submit(makeFn(), 'alice').ok, true);
  assert.equal(gov.isCallable('isAdult', '1.0.0'), false);
  assert.equal(gov.record('isAdult', '1.0.0')?.state, 'draft');
  const invalid = gov.submit(makeFn({ name: 'noExec', execute: undefined }), 'alice');
  assert.equal(invalid.ok, false); // entry-mismatch：双入口皆缺
});

test('AC-03 继承：isolated-extension 提交被 Core 拒绝腿拦下（ac-03-pending）', () => {
  const gov = createFunctionGovernance('t1');
  const res = gov.submit(makeFn({ name: 'thirdParty', trust: 'isolated-extension' }), 'alice');
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.details?.reason, 'ac-03-pending');
});

test('主链推进：draft→static-check→permission-review→testing→published；越级拒绝', () => {
  const gov = createFunctionGovernance('t1');
  gov.submit(makeFn(), 'alice');
  assert.equal(gov.advance('isAdult', '1.0.0', 'published').ok, false); // 越级
  for (const to of ['static-check', 'permission-review', 'testing', 'published'] as PublishState[]) {
    assert.equal(gov.advance('isAdult', '1.0.0', to).ok, true, to);
  }
  assert.equal(gov.isCallable('isAdult', '1.0.0'), true);
});

test('freeze/retire/rollback：冻结仍可调用、下线不可调用、回滚是动作恢复 published', () => {
  const gov = createFunctionGovernance('t1', () => 1);
  const events: string[] = [];
  gov.onStateChange((e) => events.push(`${e.from}->${e.to}`));
  gov.submit(makeFn(), 'alice');
  for (const to of ['static-check', 'permission-review', 'testing', 'published'] as PublishState[]) {
    gov.advance('isAdult', '1.0.0', to);
  }
  assert.equal(gov.freeze('isAdult', '1.0.0').ok, true);
  assert.equal(gov.isCallable('isAdult', '1.0.0'), true); // 冻结锁内容不锁可用性
  assert.equal(gov.retire('isAdult', '1.0.0').ok, true);
  assert.equal(gov.isCallable('isAdult', '1.0.0'), false);
  assert.equal(gov.rollback('isAdult', '1.0.0').ok, true); // 回滚动作：retired → published
  assert.equal(gov.isCallable('isAdult', '1.0.0'), true);
  assert.equal(gov.rollback('isAdult', '1.0.0').ok, false); // published 上再回滚拒绝
  const log = gov.auditLog();
  assert.equal(log[log.length - 1].action, 'rollback');
  assert.equal(log[log.length - 1].from, 'retired');
  assert.equal(events.includes('frozen->retired'), true); // 缓存失效事件面
  assert.equal(events.includes('retired->published'), true);
});

test('同名同版本重复提交拒绝（版本不可变，变更产生新版本）', () => {
  const gov = createFunctionGovernance('t1');
  gov.submit(makeFn(), 'alice');
  const again = gov.submit(makeFn({ description: 'changed' }), 'alice');
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.error.details?.reason, 'version-immutable');
  assert.equal(gov.submit(makeFn({ version: '1.1.0' }), 'alice').ok, true); // 新版本合法
});

test('publishedDefinitions 只含 published/frozen（供租户 Builder extend）', () => {
  const gov = createFunctionGovernance('t1');
  gov.submit(makeFn(), 'alice'); // draft
  gov.submit(makeFn({ name: 'fn2' }), 'alice');
  for (const to of ['static-check', 'permission-review', 'testing', 'published'] as PublishState[]) {
    gov.advance('fn2', '1.0.0', to);
  }
  gov.freeze('fn2', '1.0.0');
  assert.deepEqual(gov.publishedDefinitions().map((d) => d.name), ['fn2']);
});

test('七态 → 五值投影冻结（L2610 映射逐条）', () => {
  assert.deepEqual(DEFINITION_STATUS_PROJECTION, {
    'draft': 'draft', 'static-check': 'validating', 'permission-review': 'validating',
    'testing': 'validating', 'published': 'published', 'frozen': 'frozen', 'retired': 'retired',
  });
});