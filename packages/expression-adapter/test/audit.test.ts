/**
 * 第四阶段批 4：安全审计落盘桥接与保留期治理（§14.1 expression_execution_audit / 附录 D.5 / §13.4）。
 * 覆盖审计行映射与脱敏、sink 写入、purgeAudit 租户隔离与 fail-safe、保留期截断/批量去重，
 * 以及与 @lowcode-expr/server 的端到端接线（失败/拒绝 100% 落行、成功按 traceId 采样）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lazyProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionValue, FunctionRegistrySnapshot, ProviderRead, SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { createServerRuntime } from '@lowcode-expr/server';
import {
  createAuditRetention, createExecutionAuditSink, createExpressionStore, toExecutionAuditRow,
} from '@lowcode-expr/adapter';
import type { AuditRetention, ExecutionAuditEntryLike, ExpressionStore } from '@lowcode-expr/adapter';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const PAGE_SCHEMA: TypeRef = { kind: 'object', properties: { amount: { type: NUMBER } } };
const REGISTRY: FunctionRegistrySnapshot = registerStandardFunctions().buildSnapshot();

function makeScope() {
  const values: Record<string, unknown> = { page: { amount: 100 } };
  return lazyProvider({
    namespaces: ['page'],
    read: (namespace, path): ProviderRead => {
      if (!(namespace in values)) return { status: 'missing' };
      let cur: unknown = values[namespace];
      for (const seg of path) {
        if (cur === null || typeof cur !== 'object' || !(seg in (cur as Record<string | number, unknown>))) {
          return { status: 'missing' };
        }
        cur = (cur as Record<string | number, unknown>)[seg];
      }
      return { status: 'ok', value: cur as ExpressionValue };
    },
    schema: (namespace) => (namespace === 'page' ? PAGE_SCHEMA : undefined),
    version: () => 1,
  });
}

function makePolicy(tenantId = 't1'): SecurityPolicy {
  return {
    tenantId,
    userId: 'svc-audit',
    permissions: [],
    allowedNamespaces: ['page'],
    allowedFunctions: REGISTRY.definitions.map((d) => d.name),
    allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    maxExecutionTime: 500,
    policyVersion: 'v1',
  };
}

function makeGrant(overrides: Partial<CapabilityGrant> = {}): CapabilityGrant {
  return {
    subjectId: 'u1',
    tenantId: 't1',
    profile: 'pure-sync',
    namespaces: ['page'],
    functions: REGISTRY.definitions.map((d) => d.name),
    capabilities: ['read:page'],
    propertyRules: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    policyVersion: 'v1',
    ...overrides,
  };
}

function makeEntry(overrides: Partial<ExecutionAuditEntryLike> = {}): ExecutionAuditEntryLike {
  return {
    tenantId: 't1',
    expressionId: 'e1',
    executionId: 'x1',
    traceId: 'tr-1',
    code: 'DIVISION_BY_ZERO',
    ok: false,
    sampled: true,
    at: 1234,
    ...overrides,
  };
}

test('toExecutionAuditRow：合法条目映射为冻结的脱敏行；非法条目逐字段 fail-closed', () => {
  const row = toExecutionAuditRow(makeEntry());
  assert.deepEqual(row, {
    tenantId: 't1',
    executionId: 'x1',
    expressionId: 'e1',
    traceId: 'tr-1',
    code: 'DIVISION_BY_ZERO',
    details: { ok: false, sampled: true },
    createdAt: 1234,
  });
  assert.equal(Object.isFrozen(row), true);
  assert.equal(Object.isFrozen(row.details), true);
  assert.deepEqual(Object.keys(row).sort(), [
    'code', 'createdAt', 'details', 'executionId', 'expressionId', 'tenantId', 'traceId',
  ]);

  // 脱敏：运行时条目即使夹带值原文/消息正文也不进入落盘行
  const leaked = toExecutionAuditRow({
    ...makeEntry(), value: 'secret-value', message: 'password=hunter2', userId: 'alice',
  } as never);
  assert.deepEqual(Object.keys(leaked.details as object).sort(), ['ok', 'sampled']);
  const serialized = JSON.stringify(leaked);
  assert.equal(serialized.includes('secret-value'), false);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('alice'), false);

  // 进入执行前失败（rejected / compile-error / context-error）没有 executionId：允许空串，以 traceId 关联
  const pre = toExecutionAuditRow(makeEntry({ executionId: '', expressionId: '', code: 'ACCESS_DENIED' }));
  assert.equal(pre.executionId, '');
  assert.equal(pre.traceId, 'tr-1');

  assert.throws(() => toExecutionAuditRow(null as never), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ tenantId: '' })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ code: '' })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ executionId: 1 as never })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ expressionId: null as never })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ traceId: 5 as never })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ ok: 'yes' as never })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ sampled: 1 as never })), TypeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ at: NaN })), RangeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ at: -1 })), RangeError);
  assert.throws(() => toExecutionAuditRow(makeEntry({ at: Infinity })), RangeError);
});

test('createExecutionAuditSink：映射后写入 store.recordAudit；非法 store 装配拒绝', () => {
  assert.throws(() => createExecutionAuditSink(null as never), TypeError);
  assert.throws(() => createExecutionAuditSink({} as never), TypeError);
  assert.throws(() => createExecutionAuditSink({ recordAudit: 'x' } as never), TypeError);

  const store = createExpressionStore();
  const sink = createExecutionAuditSink(store);
  sink(makeEntry());
  sink(makeEntry({ tenantId: 't2', executionId: 'x2', code: 'OK', ok: true, at: 2000 }));
  const t1Rows = store.listAudit('t1');
  assert.equal(t1Rows.length, 1);
  assert.equal(t1Rows[0].code, 'DIVISION_BY_ZERO');
  assert.deepEqual(t1Rows[0].details, { ok: false, sampled: true });
  assert.equal(store.listAudit('t2').length, 1);
  assert.equal(store.listAudit('t3').length, 0);
});

test('store.purgeAudit：租户隔离、严格小于截断时刻、非法参数 fail-safe 不删', () => {
  const store = createExpressionStore();
  const seed = (tenantId: string, executionId: string, createdAt: number): void => {
    store.recordAudit({
      tenantId, executionId, expressionId: 'e', traceId: `tr-${executionId}`, code: 'OK', createdAt,
    });
  };
  seed('t1', 'a', 100);
  seed('t1', 'b', 200);
  seed('t1', 'c', 300);
  seed('t2', 'd', 100);

  assert.equal(store.purgeAudit('t1', 200), 1);
  assert.deepEqual(store.listAudit('t1').map((r) => r.executionId), ['b', 'c']);
  assert.equal(store.listAudit('t2').length, 1);

  assert.equal(store.purgeAudit('t2', 101), 1);
  assert.equal(store.listAudit('t2').length, 0);

  // fail-safe：非法参数不删除任何行
  assert.equal(store.purgeAudit('t1', 0), 0);
  assert.equal(store.purgeAudit('', 1000), 0);
  assert.equal(store.purgeAudit('t1', NaN), 0);
  assert.equal(store.purgeAudit('t1', Infinity), 0);
  assert.equal(store.listAudit('t1').length, 2);

  assert.equal(store.purgeAudit('t1', 1000), 2);
  assert.equal(store.listAudit('t1').length, 0);
});

test('createAuditRetention：cutoff 计算、单租户 sweep、sweepAll 去重且同一截断时刻、装配校验', () => {
  assert.throws(() => createAuditRetention(null as never, { retentionMs: 1 }), TypeError);
  assert.throws(() => createAuditRetention({} as never, { retentionMs: 1 }), TypeError);
  assert.throws(() => createAuditRetention(createExpressionStore(), null as never), TypeError);
  for (const bad of [-1, NaN, Infinity]) {
    assert.throws(() => createAuditRetention(createExpressionStore(), { retentionMs: bad }), RangeError);
  }
  assert.throws(() => createAuditRetention(createExpressionStore(), { retentionMs: 1, clock: 'x' as never }), TypeError);

  const store = createExpressionStore();
  const seed = (tenantId: string, executionId: string, createdAt: number): void => {
    store.recordAudit({ tenantId, executionId, expressionId: 'e', traceId: 'tr', code: 'OK', createdAt });
  };
  seed('t1', 'a', 100);
  seed('t1', 'b', 500);
  seed('t2', 'c', 100);
  seed('t2', 'd', 900);

  let now = 1000;
  const retention: AuditRetention = createAuditRetention(store, { retentionMs: 600, clock: () => now });
  assert.equal(retention.retentionMs, 600);
  assert.equal(retention.cutoff(), 400);

  assert.equal(retention.sweep('t1'), 1);
  assert.deepEqual(store.listAudit('t1').map((r) => r.executionId), ['b']);
  assert.equal(store.listAudit('t2').length, 2);

  // sweepAll：重复 tenantId 去重、所有租户共用同一截断时刻
  const calls: Array<{ tenantId: string; before: number }> = [];
  const spyStore: Pick<ExpressionStore, 'purgeAudit'> = {
    purgeAudit(tenantId, before) {
      calls.push({ tenantId, before });
      return store.purgeAudit(tenantId, before);
    },
  };
  const spyRetention = createAuditRetention(spyStore, { retentionMs: 600, clock: () => now });
  assert.equal(spyRetention.sweepAll(['t1', 't2', 't1']), 1);
  assert.deepEqual(calls, [
    { tenantId: 't1', before: 400 },
    { tenantId: 't2', before: 400 },
  ]);
  assert.equal(store.listAudit('t2').length, 1);
  assert.throws(() => spyRetention.sweepAll('t1' as never), TypeError);

  now = 1600;
  assert.equal(retention.cutoff(), 1000);
  assert.equal(retention.sweepAll(['t1', 't2']), 2);
  assert.equal(store.listAudit('t1').length, 0);
  assert.equal(store.listAudit('t2').length, 0);

  // retentionMs=0：截断时刻即当前时刻（严格小于，等于当前时刻的行保留）
  seed('t1', 'now-row', 2000);
  const zero = createAuditRetention(store, { retentionMs: 0, clock: () => 2000 });
  assert.equal(zero.cutoff(), 2000);
  assert.equal(zero.sweep('t1'), 0);
  assert.equal(store.listAudit('t1').length, 1);
});

test('端到端接线：server audit.sink 接 createExecutionAuditSink(store)，失败/拒绝 100% 落行、成功按采样、保留期清理', () => {
  const store = createExpressionStore();
  let now = 10_000;
  const runtime = createServerRuntime({
    tenants: [{ tenantId: 't1', languageVersion: '1.0.0', policy: makePolicy(), registry: REGISTRY, scope: makeScope() }],
    audit: { sink: createExecutionAuditSink(store), clock: () => now },
  });
  const grant = makeGrant();

  const okRes = runtime.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant, traceId: 'e2e-ok' });
  assert.equal(okRes.status, 'ok');
  assert.equal(store.listAudit('t1').length, 0);

  const compileRes = runtime.evaluate({ tenantId: 't1', source: 'page.amount >=', profile: 'pure-sync', grant, traceId: 'e2e-compile' });
  assert.equal(compileRes.status, 'compile-error');
  const ctxRes = runtime.evaluate({
    tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant({ tenantId: 't-other' }), traceId: 'e2e-ctx',
  });
  assert.equal(ctxRes.status, 'context-error');
  const runtimeRes = runtime.evaluate({
    tenantId: 't1', source: 'page.amount / (page.amount - 100)', profile: 'pure-sync', grant, traceId: 'e2e-runtime',
  });
  assert.equal(runtimeRes.status, 'runtime-error');
  const rejectedRes = runtime.evaluate({
    tenantId: 'tx', source: 'page.amount', profile: 'pure-sync', grant, traceId: 'e2e-unknown',
  });
  assert.equal(rejectedRes.status, 'rejected');

  const rows = store.listAudit('t1');
  assert.equal(rows.length, 3);
  const byTrace = new Map(rows.map((r) => [r.traceId, r]));
  const compileRow = byTrace.get('e2e-compile')!;
  assert.ok(compileRow.code.length > 0 && compileRow.code !== 'OK');
  assert.equal(compileRow.executionId, '');
  assert.deepEqual(compileRow.details, { ok: false, sampled: true });
  assert.equal(compileRow.createdAt, 10_000);
  const ctxRow = byTrace.get('e2e-ctx')!;
  assert.equal(ctxRow.code, 'CONTEXT_INVALID');
  assert.equal(ctxRow.executionId, '');
  assert.ok(ctxRow.expressionId.length > 0);
  const runtimeRow = byTrace.get('e2e-runtime')!;
  assert.equal(runtimeRow.code, 'DIVISION_BY_ZERO');
  assert.ok(runtimeRow.executionId.length > 0);
  assert.ok(runtimeRow.expressionId.length > 0);
  assert.deepEqual(runtimeRow.details, { ok: false, sampled: true });

  // 未知租户的拒绝审计按请求 tenantId 落行（executionId 空，以 traceId 关联）
  const txRows = store.listAudit('tx');
  assert.equal(txRows.length, 1);
  assert.equal(txRows[0].code, 'ACCESS_DENIED');
  assert.equal(txRows[0].executionId, '');
  assert.equal(txRows[0].traceId, 'e2e-unknown');

  // 成功按 traceId 确定性采样：采样率 1 → OK 行落盘
  const store2 = createExpressionStore();
  const sampling = createServerRuntime({
    tenants: [{ tenantId: 't1', languageVersion: '1.0.0', policy: makePolicy(), registry: REGISTRY, scope: makeScope() }],
    audit: { sink: createExecutionAuditSink(store2), clock: () => now, successSampleRate: 1 },
  });
  const ok2 = sampling.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant, traceId: 'e2e-ok-sampled' });
  assert.equal(ok2.status, 'ok');
  const okRows = store2.listAudit('t1');
  assert.equal(okRows.length, 1);
  assert.equal(okRows[0].code, 'OK');
  assert.deepEqual(okRows[0].details, { ok: true, sampled: true });
  assert.ok(okRows[0].executionId.length > 0);

  // 保留期治理：推进时钟后按租户清理过期行，新行保留
  now = 10_000 + 5_000;
  sampling.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant, traceId: 'e2e-ok-new' });
  assert.equal(store2.listAudit('t1').length, 2);
  const retention = createAuditRetention(store2, { retentionMs: 3_000, clock: () => now });
  assert.equal(retention.sweep('t1'), 1);
  assert.deepEqual(store2.listAudit('t1').map((r) => r.traceId), ['e2e-ok-new']);
});
