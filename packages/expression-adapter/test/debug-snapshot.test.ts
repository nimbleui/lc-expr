/**
 * 第三阶段批 4：调试快照治理（§13.4 六项 / §7.7 / T2-TENANT-01~03 快照腿）。
 * 覆盖：显式授权闸（capture/view）、内置 denylist 恒脱敏+策略追加键+摘要截断、
 * 值级准入线（valueLevel 缺省 false）、容量淘汰最旧、过期清理、访问审计四态、
 * 跨租户不泄漏存在性、按租户清理、形状拒绝、装配拒绝。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDebugSnapshotService } from '@lowcode-expr/adapter';
import type { DebugSnapshotOptions, SnapshotCaptureInput } from '@lowcode-expr/adapter';

function svc(over: Partial<DebugSnapshotOptions> = {}, now: () => number = () => 1000) {
  return createDebugSnapshotService({ authorize: () => true, clock: now, ...over });
}
// cast 刻意：形状拒绝用例要传非法载荷（嵌套对象/空标识），类型层放行交给运行期判据
const cap = (over: Record<string, unknown> = {}): SnapshotCaptureInput => ({
  tenantId: 't-d', expressionId: 'e1', creator: 'alice',
  structural: { 'page.user.age': 'number', 'page.user.name': 'string' },
  ...over,
} as SnapshotCaptureInput);

test('显式授权闸：capture/view 未授权 → ACCESS_DENIED（无默认放行）', () => {
  const s = svc({ authorize: (t, subject) => subject === 'alice' });
  const r = s.capture(cap({ creator: 'bob' }));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'ACCESS_DENIED');
  assert.equal(s.capture(cap()).ok, true);
  const v = s.view('t-d', 'e1', 'bob');
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.error.code, 'ACCESS_DENIED');
  assert.equal(s.view('t-d', 'e1', 'alice').ok, true);
});

test('内置 denylist 恒脱敏：password/token/secret/authorization/cookie 子串命中替换占位串', () => {
  const s = svc();
  s.capture(cap({
    structural: {
      'page.userPassword': 'hunter2', 'page.auth_token': 'abc', 'page.secretKey': 'k',
      'page.Authorization': 'Bearer x', 'page.cookie': 'sid=1', 'page.user.age': 'number',
    },
  }));
  const v = s.view('t-d', 'e1', 'alice');
  assert.equal(v.ok, true);
  if (!v.ok || !v.value) return;
  const p = v.value.payload;
  for (const k of ['page.userPassword', 'page.auth_token', 'page.secretKey', 'page.Authorization', 'page.cookie']) {
    assert.equal(p[k], '[REDACTED]', k);
  }
  assert.equal(p['page.user.age'], 'number'); // 非敏感键原样
});

test('策略追加键 + 摘要截断：extraDenyKeys 全等命中；超长字符串截断加 …', () => {
  const s = svc({ policy: { extraDenyKeys: ['salary'], maxSummaryLength: 5 } });
  s.capture(cap({ structural: { salary: 99999, note: 'abcdefghij', short: 'ab' } }));
  const v = s.view('t-d', 'e1', 'alice');
  assert.equal(v.ok, true);
  if (!v.ok || !v.value) return;
  assert.equal(v.value.payload.salary, '[REDACTED]');
  assert.equal(v.value.payload.note, 'abcde…');
  assert.equal(v.value.payload.short, 'ab');
});

test('值级准入线：valueLevel 缺省 false 只收结构信息；显式 true 才合并值级摘要（仍脱敏）', () => {
  const s = svc();
  s.capture(cap({ valueSummaries: { 'page.user.email': 'Zhang San', 'page.token': 'raw' } }));
  const v1 = s.view('t-d', 'e1', 'alice');
  assert.equal(v1.ok, true);
  if (v1.ok && v1.value) {
    assert.equal(v1.value.payload['page.user.email'], undefined); // 未开值级 → 不合并
  }
  s.capture(cap({ valueLevel: true, valueSummaries: { 'page.user.email': 'Zhang San', 'page.token': 'raw' } }));
  const v2 = s.view('t-d', 'e1', 'alice');
  assert.equal(v2.ok, true);
  if (v2.ok && v2.value) {
    assert.equal(v2.value.payload['page.user.email'], 'Zhang San');
    assert.equal(v2.value.payload['page.token'], '[REDACTED]'); // 值级仍经脱敏
  }
});

test('容量淘汰：超 maxSnapshotsPerTenant 删最旧 createdAt', () => {
  let t = 1000;
  const s = svc({ maxSnapshotsPerTenant: 2 }, () => t);
  s.capture(cap({ expressionId: 'e1' })); t += 10;
  s.capture(cap({ expressionId: 'e2' })); t += 10;
  s.capture(cap({ expressionId: 'e3' }));
  const v1 = s.view('t-d', 'e1', 'alice');
  assert.equal(v1.ok, true);
  if (v1.ok) assert.equal(v1.value, undefined); // 最旧被淘汰
  const v2 = s.view('t-d', 'e2', 'alice');
  assert.equal(v2.ok, true);
  if (v2.ok) assert.ok(v2.value);
  const v3 = s.view('t-d', 'e3', 'alice');
  assert.equal(v3.ok, true);
  if (v3.ok) assert.ok(v3.value);
});

test('保留期限：过期拒返并清理（访问时扫）', () => {
  let t = 1000;
  const s = svc({ retentionMs: 100 }, () => t);
  s.capture(cap());
  const before = s.view('t-d', 'e1', 'alice');
  assert.equal(before.ok, true);
  if (before.ok) assert.ok(before.value);
  t = 1200; // 过期
  const v = s.view('t-d', 'e1', 'alice');
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.value, undefined);
});

test('访问审计：ok/missing/expired/denied 四态逐次落行（viewer/tenant/accessedAt）', () => {
  let t = 1000;
  const s = svc({ authorize: (t2, subject) => subject === 'alice', retentionMs: 100 }, () => t);
  s.capture(cap());
  s.view('t-d', 'e1', 'alice'); // ok
  s.view('t-d', 'nope', 'alice'); // missing
  s.view('t-d', 'e1', 'bob'); // denied
  t = 1200;
  s.view('t-d', 'e1', 'alice'); // expired
  const audit = s.listAccessAudit('t-d');
  assert.deepEqual(audit.map(a => a.outcome), ['ok', 'missing', 'denied', 'expired']);
  assert.equal(audit[0].viewer, 'alice');
  assert.equal(audit[0].accessedAt, 1000);
  assert.equal(audit[3].accessedAt, 1200);
  assert.deepEqual(s.listAccessAudit('other'), []); // 租户过滤
});

test('跨租户不泄漏存在性：view 他租户快照 → ok(undefined)', () => {
  const s = svc();
  s.capture(cap());
  const v = s.view('t-other', 'e1', 'alice');
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.value, undefined);
});

test('按租户清理：purgeTenant 清快照+审计，返回清除数；他租户不受影响', () => {
  const s = svc();
  s.capture(cap());
  s.capture(cap({ tenantId: 't-other', expressionId: 'e9' }));
  s.view('t-d', 'e1', 'alice');
  assert.equal(s.purgeTenant('t-d'), 1);
  assert.deepEqual(s.listAccessAudit('t-d'), []); // 清理后先断言审计为空（后续 view 会再落审计行）
  const gone = s.view('t-d', 'e1', 'alice');
  assert.equal(gone.ok, true);
  if (gone.ok) assert.equal(gone.value, undefined);
  const other = s.view('t-other', 'e9', 'alice');
  assert.equal(other.ok, true);
  if (other.ok) assert.ok(other.value); // 他租户快照仍在
});

test('形状拒绝：非空标识/标量 structural/嵌套对象 → ARTIFACT_INVALID + kind=debug-snapshot', () => {
  const s = svc();
  assert.equal(s.capture(cap({ creator: '' })).ok, false);
  const r = s.capture(cap({ structural: { a: { b: 1 } } }));
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'ARTIFACT_INVALID');
    assert.equal(r.error.details?.kind, 'debug-snapshot');
  }
  const r2 = s.capture(cap({ valueSummaries: { a: [1] } }));
  assert.equal(r2.ok, false);
});

test('装配拒绝：缺 authorize → TypeError；非正整数容量/期限/截断 → RangeError', () => {
  assert.throws(() => createDebugSnapshotService({} as never), TypeError);
  for (const over of [{ maxSnapshotsPerTenant: 0 }, { retentionMs: -1 }, { policy: { maxSummaryLength: 1.5 } }]) {
    assert.throws(() => svc(over), RangeError);
  }
});

test('同表达式重捕获按替换：payload 更新、createdAt 刷新（store 同口径）', () => {
  let t = 1000;
  const s = svc({}, () => t);
  s.capture(cap());
  t = 2000;
  s.capture(cap({ structural: { 'page.x': 'boolean' } }));
  const v = s.view('t-d', 'e1', 'alice');
  assert.equal(v.ok, true);
  if (v.ok && v.value) {
    assert.equal(v.value.createdAt, 2000);
    assert.equal(v.value.payload['page.x'], 'boolean');
    assert.equal(v.value.payload['page.user.age'], undefined); // 替换非合并
  }
});