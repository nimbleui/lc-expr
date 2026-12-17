/**
 * 批 3 测试：平台侧依赖图（§8.2/§8.3，T2-DEP-01~06 逐条映射）。
 * 环检测/双向前缀/拓扑序/轮次去抖/租户隔离各带正负对照；F-74 的产出方归属单独钉。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider } from '@lowcode-expr/core';
import type { DependencyDescriptor, SecurityPolicy } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { createDependencyGraph } from '@lowcode-expr/adapter';

const dep = (namespace: string, path: (string | number)[], dynamic = false): DependencyDescriptor =>
  ({ namespace, path, dynamic, access: 'read' });

// ---------- T2-DEP-05 双向前缀失效（F-60） ----------

test('双向前缀：深依赖 [user,role] 被浅失效 [user] 命中（授浅读深）', () => {
  const g = createDependencyGraph('t1');
  g.register('e1', [dep('page', ['user', 'role'])]);
  assert.deepEqual(g.invalidate('page', ['user']), ['e1']);
});

test('双向前缀：浅依赖 [user] 被深失效 [user,role,x] 命中（整表替换方向）', () => {
  const g = createDependencyGraph('t1');
  g.register('e2', [dep('page', ['user'])]);
  assert.deepEqual(g.invalidate('page', ['user', 'role', 'x']), ['e2']);
});

test('全等匹配也命中；无关路径/异命名空间不命中（负对照）', () => {
  const g = createDependencyGraph('t1');
  g.register('e1', [dep('page', ['user', 'role'])]);
  assert.deepEqual(g.invalidate('page', ['user', 'role']), ['e1']);
  assert.deepEqual(g.invalidate('page', ['user', 'name']), []);
  assert.deepEqual(g.invalidate('form', ['user']), []);
  assert.deepEqual(g.invalidate('page', ['usr']), []); // 前缀按段比，不是字符串前缀
});

test('dependentsOf 同判据、字典序返回（影响分析面）', () => {
  const g = createDependencyGraph('t1');
  g.register('e-b', [dep('page', ['user'])]);
  g.register('e-a', [dep('page', ['user', 'role'])]);
  assert.deepEqual(g.dependentsOf('page', ['user']), ['e-a', 'e-b']);
});

// ---------- T2-DEP-04 成环拒绝 + T2-DEP-06 产出方归属（F-74） ----------

test('成环整批拒绝：DEPENDENCY_CYCLE/semantic/retryable=false/cyclePath 串（F-74 必填面）', () => {
  const g = createDependencyGraph('t1');
  assert.equal(g.register('e-a', [dep('page', ['y'])], [{ namespace: 'page', path: ['x'] }]).ok, true);
  const res = g.register('e-b', [dep('page', ['x'])], [{ namespace: 'page', path: ['y'] }]);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.code, 'DEPENDENCY_CYCLE');
    assert.equal(res.error.phase, 'semantic');
    assert.equal(res.error.retryable, false);
    assert.equal(res.error.details?.cyclePath, 'e-a > e-b > e-a');
    assert.equal(res.error.expressionId, 'e-a'); // 环路起点 = 字典序最小
    assert.equal(res.error.span, undefined); // 附录 E 该行 span 归属 none
  }
  // 整批拒绝：真图零写入（不写入半条边）
  assert.deepEqual(g.dependentsOf('page', ['x']), []);
  assert.equal(g.detectCycle(), null);
});

test('cyclePath 归一：注册顺序反转不改变起点与方向（T2-DEP-06④）', () => {
  const g = createDependencyGraph('t1');
  g.register('e-b', [dep('page', ['x'])], [{ namespace: 'page', path: ['y'] }]);
  const res = g.register('e-a', [dep('page', ['y'])], [{ namespace: 'page', path: ['x'] }]);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.details?.cyclePath, 'e-a > e-b > e-a');
});

test('cyclePath 归一：非环根从大 id 进环时仍旋转到最小起点（M3 靶）', () => {
  const g = createDependencyGraph('t1');
  // e-a（最小 id，非环成员）写 z；e-c 读 z 与 x、写 y；e-b 读 y、写 x。环 = {e-b, e-c}。
  // DFS 从 e-a 经 z 先进 e-c（大 id），自然环序 c > b，归一必须旋转到 e-b 起点。
  g.register('e-a', [], [{ namespace: 'page', path: ['z'] }]);
  g.register('e-b', [dep('page', ['y'])], [{ namespace: 'page', path: ['x'] }]);
  const res = g.register('e-c', [dep('page', ['x']), dep('page', ['z'])], [{ namespace: 'page', path: ['y'] }]);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error.details?.cyclePath, 'e-b > e-c > e-b');
    assert.equal(res.error.expressionId, 'e-b');
  }
});

test('自环（读写同一路径）拒绝：cyclePath = a > a', () => {
  const g = createDependencyGraph('t1');
  const res = g.register('e-s', [dep('form', ['total'])], [{ namespace: 'form', path: ['total'] }]);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.details?.cyclePath, 'e-s > e-s');
});

test('无环图 detectCycle 恒 null；三节点环归一到最小起点', () => {
  const g = createDependencyGraph('t1');
  g.register('e-a', [dep('page', ['z'])], [{ namespace: 'page', path: ['x'] }]);
  g.register('e-b', [dep('page', ['x'])], [{ namespace: 'page', path: ['y'] }]);
  assert.equal(g.detectCycle(), null);
  const res = g.register('e-c', [dep('page', ['y'])], [{ namespace: 'page', path: ['z'] }]);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.details?.cyclePath, 'e-a > e-b > e-c > e-a');
});

test('T2-DEP-06② 反向：Core compile 永不产出 DEPENDENCY_CYCLE（平台独占检出点）', () => {
  const registry = registerStandardFunctions().buildSnapshot();
  const policy: SecurityPolicy = {
    tenantId: 't1', userId: 'p', permissions: [],
    allowedNamespaces: ['page'], allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    maxExecutionTime: 50, policyVersion: 'p1',
  };
  const engine = createExpressionEngine({
    languageVersion: '1.0.0', registry, policy,
    scope: snapshotProvider({ values: { page: {} }, versions: {} }),
  });
  const res = engine.compile('page.x + page.y', { profile: 'transform' });
  assert.equal(res.diagnostics.some((d) => d.code === 'DEPENDENCY_CYCLE'), false);
  engine.dispose();
});

// ---------- T2-DEP-03 批量拓扑去抖 ----------

test('拓扑序：直接命中集合内写者先于读者（invalidate 返回已排序）', () => {
  const g = createDependencyGraph('t1');
  // e-w 读 price 写 total；e-r 读 price 与 total。price 变化直接命中两者，e-w 必须先重算。
  // 传递传播不靠命中闭包：e-w 写回 total 后的 invalidate 再拉 e-r（轮内去抖用例承载）。
  g.register('e-r', [dep('page', ['price']), dep('page', ['total'])]);
  g.register('e-w', [dep('page', ['price'])], [{ namespace: 'page', path: ['total'] }]);
  assert.deepEqual(g.invalidate('page', ['price']), ['e-w', 'e-r']);
});

test('轮内去抖：已返回表达式不再重复返回；关轮后恢复（规则 3 防自激）', () => {
  const g = createDependencyGraph('t1');
  g.register('e-w', [dep('page', ['price'])], [{ namespace: 'page', path: ['total'] }]);
  g.register('e-r', [dep('page', ['total'])]);
  g.beginRound();
  assert.deepEqual(g.invalidate('page', ['price']), ['e-w']); // 直接命中只有写者
  assert.deepEqual(g.invalidate('page', ['total']), ['e-r']); // 写回触发读者，本轮首次
  assert.deepEqual(g.invalidate('page', ['total']), []); // 再次触发：e-r 已返回 ⇒ 空（防自激）
  g.endRound();
  assert.deepEqual(g.invalidate('page', ['total']), ['e-r']);
});

test('轮内合并：多条 invalidate 的命中并集按拓扑序一次返回', () => {
  const g = createDependencyGraph('t1');
  g.register('e-1', [dep('page', ['a'])]);
  g.register('e-2', [dep('page', ['b'])]);
  g.beginRound();
  assert.deepEqual(g.invalidate('page', ['a']), ['e-1']);
  assert.deepEqual(g.invalidate('page', ['b']), ['e-2']); // e-1 已返回，不重复
  g.endRound();
});

// ---------- T2-DEP-02 动态补边 ----------

test('dynamic 描述符：补边前按命名空间级扩大失效（宁可扩大不能漏报）', () => {
  const g = createDependencyGraph('t1');
  g.register('e-d', [dep('page', ['rows', 0, 'age'], true)]);
  assert.deepEqual(g.invalidate('page', ['unrelated']), ['e-d']); // 命名空间级命中
  assert.deepEqual(g.invalidate('form', ['unrelated']), []); // 异命名空间不扩大
});

test('重注册替换：重编译后旧边不再命中（替换语义，ADR-0003）', () => {
  const g = createDependencyGraph('t1');
  g.register('e-1', [dep('page', ['old'])]);
  g.register('e-1', [dep('page', ['new'])]);
  assert.deepEqual(g.invalidate('page', ['old']), []);
  assert.deepEqual(g.invalidate('page', ['new']), ['e-1']);
});

// ---------- T2-DEP-01 写侧顺序（集成） ----------

test('写侧顺序：先推进 version 再 invalidate，重算读到新值（§8.3 规则 1 正向流程）', () => {
  const registry = registerStandardFunctions().buildSnapshot();
  const policy: SecurityPolicy = {
    tenantId: 't1', userId: 'p', permissions: [],
    allowedNamespaces: ['page'], allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    maxExecutionTime: 50, policyVersion: 'p1',
  };
  const scope = snapshotProvider({ values: { page: {} }, versions: {} });
  const engine = createExpressionEngine({ languageVersion: '1.0.0', registry, policy, scope });
  const compiled = engine.compile('page.price', { profile: 'transform', expressionId: 'e-price' });
  assert.equal(compiled.success, true);
  const g = createDependencyGraph('t1');
  g.register('e-price', compiled.artifact!.dependencies);

  const grant = {
    subjectId: 'u1', tenantId: 't1', profile: 'transform' as const,
    namespaces: ['page'], functions: [], capabilities: [],
    propertyRules: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
    policyVersion: 'p1',
  };
  const run = (version: number, price: number) => {
    // 写侧：先推进版本（新快照携带新 versions），再 invalidate
    const data = snapshotProvider({ values: { page: { price } }, versions: { page: version } });
    const affected = g.invalidate('page', ['price']);
    assert.deepEqual(affected, ['e-price']);
    const ctx = engine.createContext({
      profile: 'transform', grant, scope: data,
      expression: compiled.artifact!, traceId: `tr-v${version}`, tenantId: 't1',
    });
    assert.equal(ctx.ok, true);
    if (!ctx.ok) return undefined;
    const out = engine.evaluateSync(compiled.artifact!, ctx.value);
    return out.ok ? out.value : out.error.code;
  };
  assert.equal(run(1, 10), 10);
  assert.equal(run(2, 20), 20);
  engine.dispose();
});

// ---------- 租户隔离与边界 ----------

test('租户隔离：两实例边互不可见（§8.3 规则 5）', () => {
  const a = createDependencyGraph('t-a');
  const b = createDependencyGraph('t-b');
  a.register('e-1', [dep('page', ['x'])]);
  assert.deepEqual(b.invalidate('page', ['x']), []);
  assert.deepEqual(a.invalidate('page', ['x']), ['e-1']);
});

test('装配/注册边界 fail-closed：空 tenantId / 空 expressionId / 畸形描述符抛宿主错', () => {
  assert.throws(() => createDependencyGraph(''), TypeError);
  const g = createDependencyGraph('t1');
  assert.throws(() => g.register('', []), TypeError);
  assert.throws(() => g.register('e', [{ namespace: 'page', path: ['x'], dynamic: false, access: 'write' } as unknown as DependencyDescriptor]), TypeError);
});