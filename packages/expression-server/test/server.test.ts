/**
 * 服务端运行时测试：装配校验、请求前置拒绝、同步/异步求值、多租户隔离、审计采样与 dispose。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServerRuntime } from '@lowcode-expr/server';
import type { ServerAuditEntry, ServerEvalRequest } from '@lowcode-expr/server';
import {
  makeAsyncRegistry, makeGrant, makePolicy, makeTenantConfig,
} from './helpers';

test('装配校验：tenants 非空、tenantId 唯一且与 policy 一致、scope 必需、audit 参数校验', () => {
  const base = makeTenantConfig();
  assert.throws(() => createServerRuntime(null as never), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [] }), RangeError);
  assert.throws(() => createServerRuntime({ tenants: [base, base] }), RangeError);
  assert.throws(() => createServerRuntime({ tenants: [{ ...base, tenantId: 'other' }] }), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [{ ...base, scope: null as never }] }), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [base], audit: { sink: null as never } }), TypeError);
  assert.throws(() => createServerRuntime({ tenants: [base], audit: { sink: () => {}, successSampleRate: 1.5 } }), RangeError);
  assert.throws(() => createServerRuntime({ tenants: [base], audit: { sink: () => {}, successSampleRate: -0.1 } }), RangeError);
  assert.throws(() => createServerRuntime({ tenants: [base], idFactory: 'x' as never }), TypeError);

  const rt = createServerRuntime({ tenants: [base] });
  assert.deepEqual([...rt.tenants], ['t1']);
  assert.equal(rt.hasTenant('t1'), true);
  assert.equal(rt.hasTenant('t2'), false);
  assert.ok(rt.engineOf('t1'));
  assert.equal(rt.engineOf('t2'), undefined);
});

test('同步求值：ok 响应携带 value / trace / stats / cacheHit，同源二请求命中编译缓存', () => {
  const rt = createServerRuntime({ tenants: [makeTenantConfig()] });
  const req: ServerEvalRequest = {
    tenantId: 't1', source: 'page.user.age + page.amount', profile: 'pure-sync',
    grant: makeGrant(), traceId: 'tr-1',
  };
  const r1 = rt.evaluate(req);
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'ok');
  assert.equal(r1.value, 120);
  assert.equal(r1.tenantId, 't1');
  assert.equal(r1.traceId, 'tr-1');
  assert.ok(r1.trace);
  assert.ok(r1.trace!.events.some((e) => e.kind === 'read'));
  assert.ok(r1.stats && r1.stats.steps > 0);
  assert.equal(r1.cacheHit, 'none');
  assert.ok(typeof r1.expressionId === 'string' && r1.expressionId.length > 0);
  assert.equal(r1.error, undefined);

  const r2 = rt.evaluate(req);
  assert.equal(r2.ok, true);
  assert.equal(r2.value, 120);
  assert.equal(r2.cacheHit, 'compile');
  assert.equal(rt.statsOf('t1')?.compileCount, 1);
  assert.ok((rt.statsOf('t1')?.cacheHits ?? 0) >= 1);
});

test('编译失败：status=compile-error，携带 diagnostics，不进入执行', () => {
  const rt = createServerRuntime({ tenants: [makeTenantConfig()] });
  const r = rt.evaluate({
    tenantId: 't1', source: 'page.amount >=', profile: 'pure-sync', grant: makeGrant(), traceId: 'tr-c',
  });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'compile-error');
  assert.ok(r.diagnostics?.some((d) => d.severity === 'error'));
  assert.equal(r.value, undefined);
  assert.equal(r.error, undefined);
});

test('上下文失败 / 运行期错误 / 越权：各自状态与错误码', () => {
  const rt = createServerRuntime({ tenants: [makeTenantConfig()] });
  const ctxErr = rt.evaluate({
    tenantId: 't1', source: 'page.amount', profile: 'pure-sync',
    grant: makeGrant({ tenantId: 't-other' }), traceId: 'tr-ctx',
  });
  assert.equal(ctxErr.status, 'context-error');
  assert.equal(ctxErr.error?.code, 'CONTEXT_INVALID');
  assert.equal(ctxErr.trace, undefined);

  const div = rt.evaluate({
    tenantId: 't1', source: 'page.amount / (page.amount - 100)', profile: 'pure-sync',
    grant: makeGrant(), traceId: 'tr-div',
  });
  assert.equal(div.status, 'runtime-error');
  assert.equal(div.error?.code, 'DIVISION_BY_ZERO');
  assert.ok(div.trace);
  assert.ok(div.stats);

  const denied = rt.evaluate({
    tenantId: 't1', source: 'page.amount', profile: 'pure-sync',
    grant: makeGrant({ namespaces: [] }), traceId: 'tr-deny',
  });
  assert.equal(denied.status, 'runtime-error');
  assert.equal(denied.error?.code, 'ACCESS_DENIED');
});

test('请求前置拒绝：未知租户 / 字段缺失 / 非法 profile，不进入引擎', () => {
  const rt = createServerRuntime({ tenants: [makeTenantConfig()] });
  const unknown = rt.evaluate({
    tenantId: 't-x', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'tr-u',
  });
  assert.equal(unknown.status, 'rejected');
  assert.equal(unknown.error?.code, 'ACCESS_DENIED');
  assert.equal(unknown.error?.details?.reason, 'tenant-not-registered');
  assert.equal(rt.statsOf('t1')?.compileCount, 0);

  const missing = rt.evaluate({
    tenantId: 't1', source: 123 as never, profile: 'pure-sync', grant: makeGrant(),
  });
  assert.equal(missing.status, 'rejected');
  assert.equal(missing.error?.code, 'CONTEXT_INVALID');
  assert.equal(missing.error?.details?.field, 'source');

  const badProfile = rt.evaluate({
    tenantId: 't1', source: 'page.amount', profile: 'nope' as never, grant: makeGrant(),
  });
  assert.equal(badProfile.status, 'rejected');
  assert.equal(badProfile.error?.details?.field, 'profile');

  assert.equal(rt.evaluate(null as never).status, 'rejected');
  assert.equal(rt.statsOf('t1')?.compileCount, 0);
});

test('多租户隔离：引擎 / 缓存 / 统计各自独立，跨租户 grant 被拒', () => {
  const t2 = makeTenantConfig({ tenantId: 't2', policy: makePolicy({ tenantId: 't2' }) });
  const rt = createServerRuntime({ tenants: [makeTenantConfig(), t2] });
  const r1 = rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'a' });
  const r2 = rt.evaluate({ tenantId: 't2', source: 'page.amount', profile: 'pure-sync', grant: makeGrant({ tenantId: 't2' }), traceId: 'b' });
  assert.equal(r1.status, 'ok');
  assert.equal(r2.status, 'ok');
  assert.equal(rt.statsOf('t1')?.compileCount, 1);
  assert.equal(rt.statsOf('t2')?.compileCount, 1);
  assert.notEqual(rt.engineOf('t1'), rt.engineOf('t2'));

  const cross = rt.evaluate({ tenantId: 't2', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'c' });
  assert.equal(cross.status, 'context-error');
  assert.equal(cross.error?.code, 'CONTEXT_INVALID');
});

test('审计：失败/拒绝 100% 记录，成功默认不记录；successSampleRate=1 记录 OK；sink 抛错不影响求值', () => {
  const entries: ServerAuditEntry[] = [];
  let now = 1000;
  const rt = createServerRuntime({
    tenants: [makeTenantConfig()],
    audit: { sink: (e) => entries.push(e), clock: () => now },
  });
  rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'ok-1' });
  assert.equal(entries.length, 0);

  rt.evaluate({ tenantId: 't1', source: 'page.amount >=', profile: 'pure-sync', grant: makeGrant(), traceId: 'c-1' });
  rt.evaluate({ tenantId: 't1', source: 'page.amount / (page.amount - 100)', profile: 'pure-sync', grant: makeGrant(), traceId: 'r-1' });
  rt.evaluate({ tenantId: 'tx', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'u-1' });
  assert.equal(entries.length, 3);
  assert.equal(entries[0].ok, false);
  assert.equal(entries[0].traceId, 'c-1');
  assert.equal(entries[0].sampled, true);
  assert.notEqual(entries[0].code, 'OK');
  assert.equal(entries[1].code, 'DIVISION_BY_ZERO');
  assert.ok(entries[1].executionId.length > 0);
  assert.equal(entries[2].code, 'ACCESS_DENIED');
  assert.equal(entries[2].tenantId, 'tx');
  assert.equal(entries[0].at, 1000);

  const all: ServerAuditEntry[] = [];
  const rt2 = createServerRuntime({
    tenants: [makeTenantConfig()],
    audit: { sink: (e) => all.push(e), successSampleRate: 1 },
  });
  rt2.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'ok-2' });
  assert.equal(all.length, 1);
  assert.equal(all[0].code, 'OK');
  assert.equal(all[0].ok, true);
  assert.equal(all[0].sampled, true);
  assert.equal(all[0].traceId, 'ok-2');

  const rt3 = createServerRuntime({
    tenants: [makeTenantConfig()],
    audit: { sink: () => { throw new Error('boom'); } },
  });
  const res = rt3.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'x' });
  assert.equal(res.status, 'ok');
});

test('异步求值：async-read 档 evaluateAsync 成功；同步 evaluate 走运行期拒绝；同步档 evaluateAsync 等价 evaluate', async () => {
  const registry = makeAsyncRegistry();
  const policy = makePolicy({ allowedFunctions: registry.definitions.map((d) => d.name) });
  const rt = createServerRuntime({ tenants: [makeTenantConfig({ registry, policy })] });
  const grant = makeGrant({
    profile: 'async-read',
    functions: registry.definitions.map((d) => d.name),
    capabilities: ['read:page', 'read:form', 'async'],
  });
  const req: ServerEvalRequest = {
    tenantId: 't1', source: 'await fetchName(page.amount)', profile: 'async-read', grant, traceId: 'async-1',
  };
  const res = await rt.evaluateAsync(req);
  assert.equal(res.status, 'ok');
  assert.equal(res.value, 'name-100');
  assert.ok(res.trace);
  assert.equal(res.trace!.events.some((e) => e.kind === 'call' && e.name === 'fetchName'), true);

  const syncRes = rt.evaluate(req);
  assert.equal(syncRes.status, 'runtime-error');
  assert.equal(syncRes.error?.code, 'ASYNC_NOT_ALLOWED');
  assert.equal(syncRes.error?.phase, 'execute');

  const syncReq: ServerEvalRequest = {
    tenantId: 't1', source: 'page.amount + 1', profile: 'pure-sync', grant: makeGrant(), traceId: 'async-2',
  };
  const viaAsync = await rt.evaluateAsync(syncReq);
  assert.equal(viaAsync.status, 'ok');
  assert.equal(viaAsync.value, 101);
});

test('dispose：幂等释放，之后同步/异步请求均 rejected / ENGINE_DISPOSED', async () => {
  const rt = createServerRuntime({ tenants: [makeTenantConfig()] });
  rt.evaluate({ tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant() });
  rt.dispose();
  rt.dispose();
  assert.equal(rt.engineOf('t1'), undefined);
  assert.equal(rt.statsOf('t1'), undefined);
  const req: ServerEvalRequest = {
    tenantId: 't1', source: 'page.amount', profile: 'pure-sync', grant: makeGrant(), traceId: 'after',
  };
  const r = rt.evaluate(req);
  assert.equal(r.status, 'rejected');
  assert.equal(r.error?.code, 'ENGINE_DISPOSED');
  const ra = await rt.evaluateAsync(req);
  assert.equal(ra.status, 'rejected');
  assert.equal(ra.error?.code, 'ENGINE_DISPOSED');
});
