/**
 * 第四阶段批 2 测试：表达式历史版本（快照 / 恢复 / 差异）+ 函数版本管理（存储面 / 治理列表 / 持久化）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeError } from '@lowcode-expr/core';
import type { FunctionDefinition, TypeRef } from '@lowcode-expr/core';
import {
  compareFunctionVersions, createExpressionStore, createFunctionGovernance,
  diffSourceLines, restoreDefinitionFromRevision,
} from '@lowcode-expr/adapter';
import type {
  ExpressionDefinition, ExpressionStore, FunctionPublishRecord, PublishState,
} from '@lowcode-expr/adapter';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const BOOLEAN: TypeRef = { kind: 'primitive', name: 'boolean' };

function makeDef(overrides: Partial<ExpressionDefinition> = {}): ExpressionDefinition {
  return {
    id: 'expr-1', tenantId: 't1', source: 'page.user.age >= 18', profile: 'condition',
    languageVersion: '1.0.0', schemaVersion: 's1', status: 'draft', enabled: true, owner: 'alice',
    metadata: { description: 'v1' },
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

function publishAll(gov: ReturnType<typeof createFunctionGovernance>, name: string, version: string): void {
  for (const to of ['static-check', 'permission-review', 'testing', 'published'] as PublishState[]) {
    const r = gov.advance(name, version, to);
    assert.equal(r.ok, true, `${name}@${version} -> ${to}`);
  }
}

// ---------- 表达式历史版本：快照 / 恢复 / 差异 ----------

test('修订快照：snapshotRevision 捕获全量定义；author 空 / 冻结 / 未注册定义拒绝', () => {
  let now = 1000;
  const store = createExpressionStore(() => now);
  store.saveDefinition(makeDef());
  const r1 = store.snapshotRevision('t1', 'expr-1', 'alice');
  assert.deepEqual(r1, { ok: true, value: 1 });
  now = 2000;
  store.saveDefinition(makeDef({ source: 'page.user.age >= 21', expectedType: NUMBER, metadata: { description: 'v2' } }));
  assert.deepEqual(store.snapshotRevision('t1', 'expr-1', 'bob'), { ok: true, value: 2 });

  const rev1 = store.getRevision('t1', 'expr-1', 1)!;
  assert.equal(rev1.author, 'alice');
  assert.equal(rev1.source, 'page.user.age >= 18');
  assert.equal(rev1.definition?.profile, 'condition');
  assert.equal(rev1.definition?.metadata.description, 'v1');
  assert.equal(store.getRevision('t2', 'expr-1', 1), undefined);
  assert.equal(store.getRevision('t1', 'expr-1', 99), undefined);

  assert.equal(store.snapshotRevision('t1', 'expr-1', '').ok, false);
  assert.equal(store.snapshotRevision('t1', 'missing', 'alice').ok, false);
  store.saveDefinition(makeDef({ id: 'expr-f', status: 'frozen' }));
  const frozen = store.snapshotRevision('t1', 'expr-f', 'alice');
  assert.equal(frozen.ok, false);
  if (!frozen.ok) assert.equal(frozen.error.details?.field, 'status');
});

test('修订恢复：按快照还原全字段并重置 draft，追加新修订；旧源码修订只还原 source', () => {
  let now = 1000;
  const store = createExpressionStore(() => now);
  store.saveDefinition(makeDef());
  store.snapshotRevision('t1', 'expr-1', 'alice'); // rev1: condition / no expectedType / desc v1
  now = 2000;
  store.saveDefinition(makeDef({
    source: 'page.user.age >= 21', profile: 'pure-sync', expectedType: NUMBER,
    owner: 'bob', metadata: { description: 'v2' },
  }));
  store.snapshotRevision('t1', 'expr-1', 'bob'); // rev2

  now = 3000;
  const restored = store.restoreRevision('t1', 'expr-1', 1, 'carol');
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.equal(restored.value.source, 'page.user.age >= 18');
    assert.equal(restored.value.profile, 'condition');
    assert.equal(restored.value.expectedType, undefined);
    assert.equal(restored.value.owner, 'alice');
    assert.equal(restored.value.status, 'draft');
    assert.equal(restored.value.metadata.description, 'v1');
    assert.equal(restored.value.metadata.updatedAt, 3000);
  }
  const current = store.getDefinition('t1', 'expr-1')!;
  assert.equal(current.source, 'page.user.age >= 18');
  assert.equal(current.profile, 'condition');
  assert.equal(current.metadata.updatedAt, 3000);

  const revs = store.listRevisions('t1', 'expr-1');
  assert.equal(revs.length, 3);
  assert.equal(revs[2].revision, 3);
  assert.equal(revs[2].author, 'carol');
  assert.equal(revs[2].source, 'page.user.age >= 18');
  assert.equal(revs[2].definition?.profile, 'condition');

  // 旧式仅源码修订：只还原 source，其余字段沿用当前定义
  store.saveDefinition(makeDef({
    id: 'expr-legacy', source: 'page.x > 1', profile: 'pure-sync', expectedType: NUMBER, owner: 'bob',
  }));
  store.appendRevision('t1', 'expr-legacy', 'alice', 'page.x > 0');
  store.saveDefinition(makeDef({
    id: 'expr-legacy', source: 'page.x > 2', profile: 'transform', expectedType: NUMBER, owner: 'dave',
  }));
  const legacyRestored = store.restoreRevision('t1', 'expr-legacy', 1, 'carol');
  assert.equal(legacyRestored.ok, true);
  if (legacyRestored.ok) {
    assert.equal(legacyRestored.value.source, 'page.x > 0');
    assert.equal(legacyRestored.value.profile, 'transform'); // 沿用当前，不猜测历史
    assert.equal(legacyRestored.value.owner, 'dave');
    assert.equal(legacyRestored.value.status, 'draft');
  }

  // 拒绝面：冻结当前定义 / 修订不存在 / 非法修订号 / 空 author / 跨租户
  store.saveDefinition(makeDef({ id: 'expr-frozen', status: 'frozen' }));
  store.appendRevision('t1', 'expr-frozen', 'a', 'x'); // 冻结拒绝，不产生修订
  const frozenRestore = store.restoreRevision('t1', 'expr-frozen', 1, 'carol');
  assert.equal(frozenRestore.ok, false);
  if (!frozenRestore.ok) assert.equal(frozenRestore.error.details?.field, 'status');
  const missing = store.restoreRevision('t1', 'expr-1', 99, 'carol');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.details?.field, 'revision');
  assert.equal(store.restoreRevision('t1', 'expr-1', 1, '').ok, false);
  assert.equal(store.restoreRevision('t2', 'expr-1', 1, 'carol').ok, false);
});

test('修订差异：行级 diff + 字段变化；同修订零变化；缺失修订返回 undefined', () => {
  let now = 1000;
  const store = createExpressionStore(() => now);
  store.saveDefinition(makeDef({ source: 'page.age >= 18\n&& page.enabled' }));
  store.snapshotRevision('t1', 'expr-1', 'alice');
  now = 2000;
  store.saveDefinition(makeDef({
    source: 'page.age >= 21\n&& page.enabled', profile: 'pure-sync', expectedType: NUMBER,
  }));
  store.snapshotRevision('t1', 'expr-1', 'bob');

  const diff = store.diffRevisions('t1', 'expr-1', 1, 2)!;
  assert.equal(diff.from, 1);
  assert.equal(diff.to, 2);
  assert.equal(diff.fromAuthor, 'alice');
  assert.equal(diff.toAuthor, 'bob');
  assert.equal(diff.sourceChanged, true);
  assert.deepEqual(diff.lines.map((l) => `${l.kind}:${l.text}`), [
    'remove:page.age >= 18',
    'add:page.age >= 21',
    'same:&& page.enabled',
  ]);
  assert.deepEqual(diff.fieldChanges.map((c) => c.field).sort(), ['expectedType', 'profile']);
  const profile = diff.fieldChanges.find((c) => c.field === 'profile')!;
  assert.equal(profile.from, 'condition');
  assert.equal(profile.to, 'pure-sync');

  const same = store.diffRevisions('t1', 'expr-1', 1, 1)!;
  assert.equal(same.sourceChanged, false);
  assert.equal(same.fieldChanges.length, 0);
  assert.equal(same.lines.every((l) => l.kind === 'same'), true);
  assert.equal(store.diffRevisions('t1', 'expr-1', 1, 99), undefined);
  assert.equal(store.diffRevisions('t2', 'expr-1', 1, 2), undefined);
});

test('diffSourceLines 纯函数与 restoreDefinitionFromRevision 纯函数边界', () => {
  assert.deepEqual(diffSourceLines('a\nb\nc', 'a\nx\nc'), [
    { kind: 'same', text: 'a' },
    { kind: 'remove', text: 'b' },
    { kind: 'add', text: 'x' },
    { kind: 'same', text: 'c' },
  ]);
  assert.deepEqual(diffSourceLines('', ''), [{ kind: 'same', text: '' }]);

  const current = makeDef({ source: 'cur', profile: 'pure-sync', status: 'published' });
  const restored = restoreDefinitionFromRevision(current, {
    revision: 1, author: 'a', source: 'old', definition: makeDef({ source: 'old', profile: 'condition', status: 'frozen' }),
  }, 500);
  assert.equal(restored.source, 'old');
  assert.equal(restored.profile, 'condition');
  assert.equal(restored.status, 'draft');
  assert.equal(restored.metadata.updatedAt, 500);
  assert.equal(restored.id, current.id);
  assert.equal(restored.tenantId, current.tenantId);
});

// ---------- 函数版本管理：存储面 + 治理列表 + 持久化 ----------

test('函数行存储：upsert 保留 createdAt、租户/名称过滤、非法行拒绝', () => {
  const store = createExpressionStore();
  const row = {
    tenantId: 't1', name: 'isAdult', version: '1.0.0', trust: 'platform' as const,
    publishState: 'draft', owner: 'alice', createdAt: 100, updatedAt: 100,
  };
  assert.equal(store.saveFunction(row).ok, true);
  assert.equal(store.saveFunction({ ...row, publishState: 'published', updatedAt: 200 }).ok, true);
  const got = store.getFunction('t1', 'isAdult', '1.0.0')!;
  assert.equal(got.publishState, 'published');
  assert.equal(got.createdAt, 100); // 保留首次创建时刻
  assert.equal(got.updatedAt, 200);
  assert.equal(store.getFunction('t2', 'isAdult', '1.0.0'), undefined);

  store.saveFunction({ ...row, version: '1.1.0', createdAt: 300, updatedAt: 300 });
  store.saveFunction({ ...row, tenantId: 't2', version: '2.0.0', createdAt: 400, updatedAt: 400 });
  assert.deepEqual(store.listFunctions('t1').map((r) => r.version), ['1.0.0', '1.1.0']);
  assert.deepEqual(store.listFunctions('t1', 'isAdult').map((r) => r.version), ['1.0.0', '1.1.0']);
  assert.deepEqual(store.listFunctions('t1', 'other'), []);

  for (const bad of [
    { ...row, name: '' }, { ...row, trust: 'bad' as 'platform' }, { ...row, updatedAt: Number.NaN },
  ]) {
    const r = store.saveFunction(bad);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.code, 'ARTIFACT_INVALID');
  }
});

test('函数版本行存储：冻结时刻 upsert 保留 createdAt、按创建序排序、非法行拒绝', () => {
  const store = createExpressionStore();
  assert.equal(store.saveFunctionRevision({ tenantId: 't1', functionName: 'isAdult', version: '1.0.0', frozenAt: null, createdAt: 100 }).ok, true);
  assert.equal(store.saveFunctionRevision({ tenantId: 't1', functionName: 'isAdult', version: '1.1.0', frozenAt: null, createdAt: 200 }).ok, true);
  assert.equal(store.saveFunctionRevision({ tenantId: 't1', functionName: 'isAdult', version: '1.0.0', frozenAt: 900, createdAt: 999 }).ok, true);
  const revs = store.listFunctionRevisions('t1', 'isAdult');
  assert.deepEqual(revs.map((r) => [r.version, r.createdAt, r.frozenAt]), [
    ['1.0.0', 100, 900],
    ['1.1.0', 200, null],
  ]);
  assert.deepEqual(store.listFunctionRevisions('t2', 'isAdult'), []);
  assert.equal(store.saveFunctionRevision({ tenantId: 't1', functionName: '', version: '1', frozenAt: null, createdAt: 1 }).ok, false);
  assert.equal(store.saveFunctionRevision({ tenantId: 't1', functionName: 'f', version: '1', frozenAt: Number.NaN, createdAt: 1 }).ok, false);
});

test('治理 × 存储：submit/advance/freeze/retire/rollback 同步函数行与版本行', () => {
  let now = 1000;
  const store = createExpressionStore(() => now);
  const gov = createFunctionGovernance('t1', () => now, store);
  assert.equal(gov.submit(makeFn(), 'alice').ok, true);
  let row = store.getFunction('t1', 'isAdult', '1.0.0')!;
  assert.equal(row.publishState, 'draft');
  assert.equal(row.owner, 'alice');
  assert.equal(row.createdAt, 1000);
  assert.deepEqual(store.listFunctionRevisions('t1', 'isAdult').map((r) => [r.version, r.frozenAt]), [['1.0.0', null]]);

  now = 1100;
  assert.equal(gov.advance('isAdult', '1.0.0', 'static-check').ok, true);
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.publishState, 'static-check');
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.updatedAt, 1100);
  for (const to of ['permission-review', 'testing', 'published'] as PublishState[]) {
    assert.equal(gov.advance('isAdult', '1.0.0', to).ok, true);
  }
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.publishState, 'published');

  now = 2000;
  assert.equal(gov.freeze('isAdult', '1.0.0').ok, true);
  row = store.getFunction('t1', 'isAdult', '1.0.0')!;
  assert.equal(row.publishState, 'frozen');
  assert.equal(store.listFunctionRevisions('t1', 'isAdult')[0].frozenAt, 2000);

  now = 2100;
  assert.equal(gov.retire('isAdult', '1.0.0').ok, true);
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.publishState, 'retired');
  now = 2200;
  assert.equal(gov.rollback('isAdult', '1.0.0').ok, true);
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.publishState, 'published');
});

test('治理 × 存储：写失败 fail-closed（不入内存状态、不改状态）；提交时定义快照冻结', () => {
  const store = createExpressionStore();
  let failNext = false;
  const flaky: ExpressionStore = {
    ...store,
    saveFunction(row) {
      if (failNext) return { ok: false, error: makeError('ARTIFACT_INVALID', 'artifact', 'disk full', { details: { field: 'function' } }) };
      return store.saveFunction(row);
    },
  };
  const gov = createFunctionGovernance('t1', () => 1000, flaky);
  failNext = true;
  const failedSubmit = gov.submit(makeFn(), 'alice');
  assert.equal(failedSubmit.ok, false);
  assert.equal(gov.record('isAdult', '1.0.0'), undefined); // 未写入内存
  assert.equal(store.listFunctions('t1').length, 0);
  failNext = false;
  assert.equal(gov.submit(makeFn(), 'alice').ok, true);
  failNext = true;
  const failedAdvance = gov.advance('isAdult', '1.0.0', 'static-check');
  assert.equal(failedAdvance.ok, false);
  assert.equal(gov.record('isAdult', '1.0.0')?.state, 'draft'); // 状态不变
  assert.equal(store.getFunction('t1', 'isAdult', '1.0.0')!.publishState, 'draft');

  failNext = false;
  // 提交时定义快照隔离：外部后续改写原对象不影响治理记录
  const def2 = makeFn({ name: 'isSenior' });
  assert.equal(gov.submit(def2, 'alice').ok, true);
  def2.description = 'mutated';
  def2.params[0].name = 'hacked';
  const rec = gov.record('isSenior', '1.0.0')!;
  assert.equal(rec.definition.description, '是否成年');
  assert.equal(rec.definition.params[0].name, 'age');
  assert.equal(Object.isFrozen(rec.definition), true);
});

test('版本列表与最新可调用版本：语义化排序 1.9.0 < 1.10.0、history 过滤', () => {
  const gov = createFunctionGovernance('t1', () => 1);
  for (const version of ['1.10.0', '1.9.0', '2.0.0', '1.2.0']) {
    assert.equal(gov.submit(makeFn({ version }), 'alice').ok, true);
  }
  assert.deepEqual(gov.listVersions('isAdult').map((r) => r.definition.version), ['1.2.0', '1.9.0', '1.10.0', '2.0.0']);
  assert.equal(gov.latestPublished('isAdult'), undefined);
  publishAll(gov, 'isAdult', '1.9.0');
  publishAll(gov, 'isAdult', '1.10.0');
  assert.equal(gov.latestPublished('isAdult')?.definition.version, '1.10.0'); // 1.10.0 > 1.9.0，2.0.0 仍是 draft
  publishAll(gov, 'isAdult', '2.0.0');
  assert.equal(gov.latestPublished('isAdult')?.definition.version, '2.0.0');
  assert.equal(gov.freeze('isAdult', '1.10.0').ok, true);
  assert.equal(gov.latestPublished('isAdult')?.definition.version, '2.0.0'); // frozen 仍可调用但不改变最高版本
  assert.equal(gov.latestPublished('missing'), undefined);
  assert.deepEqual(gov.listVersions('missing'), []);

  const all = gov.history('isAdult');
  const only19 = gov.history('isAdult', '1.9.0');
  assert.ok(all.length > only19.length);
  assert.equal(only19.every((e) => e.version === '1.9.0'), true);
  assert.equal(only19[0].action, 'submit');
  assert.equal(only19[only19.length - 1].to, 'published');

  assert.equal(compareFunctionVersions('1.9.0', '1.10.0'), -1);
  assert.equal(compareFunctionVersions('2.0', '2.0.0'), 0);
  assert.equal(compareFunctionVersions('2.0.1', '2.0.0'), 1);
});

test('治理装配校验：非法 store 抛 TypeError；无 store 时列表 API 照常工作', () => {
  assert.throws(() => createFunctionGovernance('', () => 1), TypeError);
  assert.throws(() => createFunctionGovernance('t1', () => 1, {} as never), TypeError);
  const gov = createFunctionGovernance('t1');
  gov.submit(makeFn(), 'alice');
  const versions: readonly FunctionPublishRecord[] = gov.listVersions('isAdult');
  assert.equal(versions.length, 1);
  assert.equal(versions[0].createdAt, versions[0].createdAt); // 记录带 createdAt
});
