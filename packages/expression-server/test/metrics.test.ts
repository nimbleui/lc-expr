/**
 * 第四阶段批 4：性能监控（§13.3 可观测字段 / §18.4 性能指标）。
 * 覆盖聚合器装配校验、记录校验、有界窗口淘汰、最近秩分位、错误率 / byCode / 缓存命中率、
 * 租户隔离与 reset；运行时五态观测、监控与审计分离、监控故障隔离。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeMetrics, createServerRuntime } from '@lowcode-expr/server';
import type {
  ExecutionObservation, MetricsSummary, RuntimeMetrics, ServerAuditEntry, ServerEvalRequest,
} from '@lowcode-expr/server';
import { makeGrant, makePolicy, makeTenantConfig } from './helpers';

function obs(overrides: Partial<ExecutionObservation> = {}): ExecutionObservation {
  return {
    tenantId: 't1',
    status: 'ok',
    code: 'OK',
    ok: true,
    cacheHit: 'none',
    elapsedMs: 10,
    steps: 5,
    functionCalls: 0,
    functionCost: 0,
    at: 1000,
    ...overrides,
  };
}

test('聚合器装配校验与记录校验：非法参数 fail-closed，未知租户返回全零汇总', () => {
  const m = createRuntimeMetrics();
  assert.throws(() => createRuntimeMetrics(null as never), TypeError);
  for (const bad of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => createRuntimeMetrics({ maxSamplesPerTenant: bad }), RangeError);
  }
  assert.throws(() => m.record(null as never), TypeError);
  assert.throws(() => m.record(obs({ tenantId: '' })), TypeError);
  assert.throws(() => m.record(obs({ elapsedMs: -1 })), RangeError);
  assert.throws(() => m.record(obs({ steps: NaN })), RangeError);
  assert.throws(() => m.record(obs({ functionCalls: '1' as never })), RangeError);
  assert.throws(() => m.record(obs({ functionCost: -0.1 })), RangeError);
  assert.throws(() => m.record(obs({ at: Infinity })), RangeError);

  const empty = m.snapshot('nobody');
  assert.equal(empty.tenantId, 'nobody');
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.errorRate, 0);
  assert.equal(empty.cacheHitRate, 0);
  assert.deepEqual(empty.byCode, {});
  assert.deepEqual(empty.latency, { p50: 0, p95: 0, max: 0, avg: 0 });
  assert.deepEqual(empty.steps, { total: 0, avg: 0 });
  assert.deepEqual(empty.functions, { calls: 0, cost: 0 });
  assert.deepEqual(empty.cacheHits, { none: 0, parse: 0, compile: 0, result: 0 });
  assert.deepEqual(m.snapshotAll(), {});
});

test('有界窗口淘汰 + 汇总口径：最近秩分位、errorRate、byCode 字典序、cacheHitRate、租户隔离与 reset', () => {
  const m = createRuntimeMetrics({ maxSamplesPerTenant: 5 });
  const statuses: ExecutionObservation['status'][] = [
    'ok', 'compile-error', 'context-error', 'runtime-error', 'rejected', 'ok', 'ok', 'runtime-error',
  ];
  const codes = [
    'OK', 'PARSE_ERROR', 'CONTEXT_INVALID', 'DIVISION_BY_ZERO', 'ACCESS_DENIED', 'OK', 'OK', 'DIVISION_BY_ZERO',
  ];
  const cacheHits: ExecutionObservation['cacheHit'][] = [
    'none', 'none', 'none', 'result', 'none', 'parse', 'compile', 'none',
  ];
  for (let i = 1; i <= 8; i++) {
    m.record(obs({
      status: statuses[i - 1],
      code: codes[i - 1],
      ok: statuses[i - 1] === 'ok',
      cacheHit: cacheHits[i - 1],
      elapsedMs: i * 10,
      steps: i,
      functionCalls: i % 2,
      functionCost: i * 0.5,
      at: 1000 + i,
    }));
  }
  m.record(obs({ tenantId: 't2', elapsedMs: 7, steps: 1, at: 2000 }));

  // 窗口只保留最近 5 条（i=4..8）：elapsed 40..80
  const s = m.snapshot('t1');
  assert.equal(s.tenantId, 't1');
  assert.equal(s.sampleCount, 5);
  assert.equal(s.ok, 2);
  assert.equal(s.compileError, 0);
  assert.equal(s.contextError, 0);
  assert.equal(s.runtimeError, 2);
  assert.equal(s.rejected, 1);
  assert.equal(s.errorRate, 3 / 5);
  assert.deepEqual(Object.keys(s.byCode), ['ACCESS_DENIED', 'DIVISION_BY_ZERO', 'OK']);
  assert.deepEqual(s.byCode, { ACCESS_DENIED: 1, DIVISION_BY_ZERO: 2, OK: 2 });
  // 最近秩法：n=5 → p50 下标 ceil(2.5)-1=2（60）；p95 下标 ceil(4.75)-1=4（80）
  assert.equal(s.latency.p50, 60);
  assert.equal(s.latency.p95, 80);
  assert.equal(s.latency.max, 80);
  assert.equal(s.latency.avg, 60);
  // i=4..8：steps 4+5+6+7+8=30；functionCalls 0+1+0+1+0=2；functionCost 2+2.5+3+3.5+4=15
  assert.deepEqual(s.steps, { total: 30, avg: 6 });
  assert.deepEqual(s.functions, { calls: 2, cost: 15 });
  assert.deepEqual(s.cacheHits, { none: 2, parse: 1, compile: 1, result: 1 });
  assert.equal(s.cacheHitRate, 3 / 5);

  const all = m.snapshotAll();
  assert.deepEqual(Object.keys(all), ['t1', 't2']);
  assert.equal(all.t2.sampleCount, 1);
  assert.equal(all.t2.latency.p50, 7);
  assert.equal(Object.isFrozen(all), true);

  m.reset('t1');
  assert.equal(m.snapshot('t1').sampleCount, 0);
  assert.equal(m.snapshot('t2').sampleCount, 1);
  m.reset();
  assert.deepEqual(m.snapshotAll(), {});
});

test('运行时五态观测：成功/编译失败/上下文失败/运行期失败/前置拒绝全量记录，字段与响应一致', async () => {
  const now = 5000;
  const metrics = createRuntimeMetrics();
  const audits: ServerAuditEntry[] = [];
  const t2 = makeTenantConfig({ tenantId: 't2', policy: makePolicy({ tenantId: 't2' }) });
  const rt = createServerRuntime({
    tenants: [makeTenantConfig(), t2],
    metrics,
    clock: () => now,
    // 审计成功采样率 0：成功不落审计，但监控仍须全量记录（监控与审计分离）
    audit: { sink: (e) => audits.push(e), clock: () => now, successSampleRate: 0 },
  });
  const grant = makeGrant();
  const okReq: ServerEvalRequest = {
    tenantId: 't1', source: 'page.user.age + page.amount', profile: 'pure-sync', grant, traceId: 'obs-ok-1',
  };

  const r1 = rt.evaluate(okReq);
  assert.equal(r1.status, 'ok');
  const r2 = rt.evaluate(okReq);
  assert.equal(r2.status, 'ok');
  const rCompile = rt.evaluate({ tenantId: 't1', source: 'page.amount >=', profile: 'pure-sync', grant, traceId: 'obs-c' });
  assert.equal(rCompile.status, 'compile-error');
  const rCtx = rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant({ tenantId: 't-other' }), traceId: 'obs-ctx' });
  assert.equal(rCtx.status, 'context-error');
  const rRuntime = rt.evaluate({ tenantId: 't1', source: 'page.amount / (page.amount - 100)', profile: 'pure-sync', grant, traceId: 'obs-rt' });
  assert.equal(rRuntime.status, 'runtime-error');
  const rUnknown = rt.evaluate({ tenantId: 'tx', source: 'page.amount', profile: 'pure-sync', grant, traceId: 'obs-u' });
  assert.equal(rUnknown.status, 'rejected');
  const rBad = rt.evaluate({ tenantId: 't1', source: 123 as never, profile: 'pure-sync', grant, traceId: 'obs-bad' });
  assert.equal(rBad.status, 'rejected');
  const rT2 = rt.evaluate({ tenantId: 't2', source: 'page.amount + 1', profile: 'pure-sync', grant: makeGrant({ tenantId: 't2' }), traceId: 'obs-t2' });
  assert.equal(rT2.status, 'ok');
  const rAsync = await rt.evaluateAsync({ tenantId: 't2', source: 'page.amount + 2', profile: 'pure-sync', grant: makeGrant({ tenantId: 't2' }), traceId: 'obs-t2-async' });
  assert.equal(rAsync.status, 'ok');

  // t1：6 条（2 ok + compile + context + runtime + 坏请求 rejected；未知租户归入 tx 桶）
  const t1 = metrics.snapshot('t1');
  assert.equal(t1.sampleCount, 6);
  assert.equal(t1.ok, 2);
  assert.equal(t1.compileError, 1);
  assert.equal(t1.contextError, 1);
  assert.equal(t1.runtimeError, 1);
  assert.equal(t1.rejected, 1);
  assert.equal(t1.errorRate, 4 / 6);
  assert.equal(t1.byCode.OK, 2);
  // context-error 与坏请求 rejected 同为 CONTEXT_INVALID 码
  assert.equal(t1.byCode.CONTEXT_INVALID, 2);
  assert.equal(t1.byCode.DIVISION_BY_ZERO, 1);
  assert.equal(Object.keys(t1.byCode).includes('ACCESS_DENIED'), false);
  assert.ok(t1.steps.total > 0);
  // 首次编译未命中；二次同源请求至少编译/结果缓存命中
  assert.equal(t1.cacheHits.none, 5);
  assert.equal(t1.cacheHits.parse + t1.cacheHits.compile + t1.cacheHits.result, 1);
  assert.equal(t1.cacheHitRate, 1 / 6);
  assert.equal(t1.latency.max >= 0, true);

  // 未知租户观测归入该 tenantId 自己的桶，不污染已注册租户
  assert.equal(metrics.snapshot('tx').sampleCount, 1);
  assert.equal(metrics.snapshot('tx').byCode.ACCESS_DENIED, 1);
  // t2：2 条（同步 + 异步）
  assert.equal(metrics.snapshot('t2').sampleCount, 2);
  assert.equal(metrics.snapshot('t2').ok, 2);
  assert.deepEqual(Object.keys(metrics.snapshotAll()), ['t1', 't2', 'tx']);

  // 审计分离：成功 0 条；失败/拒绝 5 条（compile/context/runtime/未知租户/坏请求）
  assert.equal(audits.length, 5);
  assert.equal(audits.every((a) => a.ok === false && a.sampled === true), true);
  assert.equal(audits.some((a) => a.code === 'OK'), false);
});

test('观测记录字段：自定义聚合器收到的五态记录与响应口径一致（cacheHit 优先级 / 未执行响应零 stats）', () => {
  const recorded: ExecutionObservation[] = [];
  const spy: RuntimeMetrics = {
    record(o) { recorded.push(o); },
    snapshot() { return createRuntimeMetrics().snapshot('x'); },
    snapshotAll() { return {}; },
    reset() {},
  };
  let now = 7000;
  const rt = createServerRuntime({ tenants: [makeTenantConfig()], metrics: spy, clock: () => now });
  const grant = makeGrant();

  const ok1 = rt.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant, traceId: 'f-1' });
  assert.equal(ok1.status, 'ok');
  assert.equal(recorded.length, 1);
  const o1 = recorded[0];
  assert.equal(o1.tenantId, 't1');
  assert.equal(o1.status, 'ok');
  assert.equal(o1.code, 'OK');
  assert.equal(o1.ok, true);
  assert.equal(o1.cacheHit, 'none');
  assert.equal(o1.steps, ok1.stats!.steps);
  assert.equal(o1.functionCalls, ok1.stats!.functionCalls);
  assert.equal(o1.functionCost, ok1.stats!.functionCost);
  assert.equal(o1.elapsedMs, ok1.stats!.elapsedMs);
  assert.equal(o1.at, 7000);

  now = 8000;
  const ok2 = rt.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant, traceId: 'f-2' });
  assert.equal(ok2.status, 'ok');
  const o2 = recorded[1];
  const expectedHit = ok2.stats!.cacheHit !== 'none' ? ok2.stats!.cacheHit : ok2.cacheHit;
  assert.equal(o2.cacheHit, expectedHit);
  assert.notEqual(o2.cacheHit, 'none');
  assert.equal(o2.at, 8000);

  const ce = rt.evaluate({ tenantId: 't1', source: 'page.amount >=', profile: 'pure-sync', grant, traceId: 'f-c' });
  const o3 = recorded[2];
  assert.equal(o3.status, 'compile-error');
  assert.equal(o3.ok, false);
  assert.equal(o3.cacheHit, ce.cacheHit);
  assert.equal(o3.elapsedMs, 0);
  assert.equal(o3.steps, 0);
  assert.equal(o3.functionCalls, 0);
  assert.equal(o3.functionCost, 0);
  assert.equal(o3.code.length > 0 && o3.code !== 'OK', true);

  const cx = rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant({ tenantId: 't-other' }), traceId: 'f-ctx' });
  const o4 = recorded[3];
  assert.equal(o4.status, 'context-error');
  assert.equal(o4.code, cx.error!.code);
  assert.equal(o4.code, 'CONTEXT_INVALID');
  assert.equal(o4.steps, 0);
  assert.equal(o4.cacheHit, cx.cacheHit);

  const rej = rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'nope' as never, grant, traceId: 'f-bad' });
  const o5 = recorded[4];
  assert.equal(o5.status, 'rejected');
  assert.equal(o5.code, rej.error!.code);
  assert.equal(o5.cacheHit, 'none');
  assert.equal(o5.steps, 0);
  assert.equal(o5.elapsedMs, 0);

  const div = rt.evaluate({ tenantId: 't1', source: 'page.amount / (page.amount - 100)', profile: 'pure-sync', grant, traceId: 'f-div' });
  const o6 = recorded[5];
  assert.equal(o6.status, 'runtime-error');
  assert.equal(o6.code, 'DIVISION_BY_ZERO');
  assert.equal(o6.steps, div.stats!.steps);
  assert.equal(o6.cacheHit, div.stats!.cacheHit !== 'none' ? div.stats!.cacheHit : div.cacheHit);
  assert.equal(recorded.length, 6);
});

test('装配校验与监控故障隔离：metrics/clock 形状非法装配拒绝；record 抛错不影响求值；缺省时刻来源为 Date.now', () => {
  const base = makeTenantConfig();
  assert.throws(() => createServerRuntime({ tenants: [base], metrics: {} as never }), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [base], metrics: { record: () => {} } as never }), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [base], clock: 'now' as never }), TypeError);

  const flaky: RuntimeMetrics = {
    record() { throw new Error('metrics down'); },
    snapshot() { return createRuntimeMetrics().snapshot('x'); },
    snapshotAll() { return {}; },
    reset() {},
  };
  const rt = createServerRuntime({ tenants: [base], metrics: flaky });
  const res = rt.evaluate({ tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant: makeGrant(), traceId: 'flaky' });
  assert.equal(res.status, 'ok');
  assert.equal(res.value, 101);

  const seen: ExecutionObservation[] = [];
  const spy: RuntimeMetrics = {
    record(o) { seen.push(o); },
    snapshot() { return createRuntimeMetrics().snapshot('x'); },
    snapshotAll() { return {}; },
    reset() {},
  };
  const rt2 = createServerRuntime({ tenants: [base], metrics: spy });
  rt2.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'default-clock' });
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0].at, 'number');
  assert.ok(Number.isFinite(seen[0].at) && seen[0].at > 0);
  const summary: MetricsSummary = createRuntimeMetrics().snapshot('none');
  assert.equal(summary.sampleCount, 0);
});
