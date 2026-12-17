/**
 * 第三阶段批 3：增量调度器（§8.3 计算策略 / 规则 1-3-6，T2-DEP 义务的调度腿）。
 * 覆盖：链式传播、多写目标拓扑合并（invalidateMany）、一轮一次防自激、
 * 动态补边（替换注册+命名空间级扩大）、补边成环 fail-closed、上限闸、
 * 轮生命周期（finally endRound）、空入参、装配拒绝。
 * 数据写入/version 推进属宿主契约（§8.3 规则 1），本套件以 recompute 回调模拟宿主副作用。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDependencyGraph, createIncrementalScheduler } from '@lowcode-expr/adapter';
import type { DataPath, PlatformDependencyGraph } from '@lowcode-expr/adapter';
import type { DependencyDescriptor } from '@lowcode-expr/core';

const dep = (namespace: string, path: readonly (string | number)[], dynamic = false): DependencyDescriptor =>
  ({ namespace, path, dynamic, access: 'read' });
const wp = (path: readonly (string | number)[]): DataPath => ({ namespace: 'page', path });

/** 注册助手：读依赖 + 写目标 */
function reg(graph: PlatformDependencyGraph, id: string, deps: DependencyDescriptor[], writes: DataPath[] = []) {
  const r = graph.register(id, deps, writes);
  assert.equal(r.ok, true, id);
}

test('链式传播：A→B→C 写回环承接传递，processed 按执行序', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'A', [dep('page', ['p0'])], [wp(['p1'])]);
  reg(graph, 'B', [dep('page', ['p1'])], [wp(['p2'])]);
  reg(graph, 'C', [dep('page', ['p2'])]);
  const writesBy: Record<string, DataPath[]> = { A: [wp(['p1'])], B: [wp(['p2'])], C: [] };
  const sched = createIncrementalScheduler({ graph, recompute: (id) => ({ writes: writesBy[id] }) });
  const report = sched.propagate([wp(['p0'])]);
  assert.deepEqual(report.processed, ['A', 'B', 'C']);
  assert.equal(report.supplemented, 0);
});

test('拓扑合并：初始写目标逆序给出，invalidateMany 仍按全图拓扑序（写者先于读者）', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'B', [dep('page', ['p1'])], [wp(['p2'])]);
  reg(graph, 'C', [dep('page', ['p2'])]);
  const sched = createIncrementalScheduler({
    graph,
    recompute: (id) => ({ writes: id === 'B' ? [wp(['p2'])] : [] }),
  });
  // p2 先给（C 的依赖）、p1 后给（B 的依赖）——concat 会得 [C,B] glitch，并集拓扑必 [B,C]
  const report = sched.propagate([wp(['p2']), wp(['p1'])]);
  assert.deepEqual(report.processed, ['B', 'C']); // C 只算一次（B 写回 p2 时 C 已被轮内抑制）
});

test('一轮一次：菱形依赖 D 读 p1/p2，A 双写回不得把 D 拉进队列两次', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'A', [dep('page', ['p0'])], [wp(['p1']), wp(['p2'])]);
  reg(graph, 'B', [dep('page', ['p1'])]);
  reg(graph, 'C', [dep('page', ['p2'])]);
  reg(graph, 'D', [dep('page', ['p1']), dep('page', ['p2'])]);
  const sched = createIncrementalScheduler({
    graph,
    recompute: (id) => ({ writes: id === 'A' ? [wp(['p1']), wp(['p2'])] : [] }),
  });
  const report = sched.propagate([wp(['p0'])]);
  assert.equal(report.processed[0], 'A');
  assert.equal(report.processed.filter((x) => x === 'D').length, 1);
  assert.equal(report.processed.length, 4);
});

test('动态补边：actualDeps 替换注册 + 命名空间级扩大；补边后精确路径可命中', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'X', [dep('page', ['user'], true)]);
  const sched = createIncrementalScheduler({
    graph,
    recompute: () => ({ writes: [], actualDeps: [dep('page', ['user', 'role'])] }),
  });
  // dynamic 命名空间级扩大：page 内任意写入都命中 X
  const report = sched.propagate([wp(['unrelated'])]);
  assert.deepEqual(report.processed, ['X']);
  assert.equal(report.supplemented, 1);
  // 补边后：精确路径命中（替换注册生效），旧浅路径不再作为静态边
  assert.deepEqual(graph.dependentsOf('page', ['user', 'role']), ['X']);
  assert.deepEqual(graph.invalidate('page', ['user', 'role']), ['X']);
});

test('补边前命名空间级扩大：同命名空间静态读者 Y 不得因「还没补边」漏失效（规则 2）', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'X', [dep('page', ['user'], true)]);
  reg(graph, 'Y', [dep('page', ['other'])]); // 静态读者：初始写 page.foo 不命中 Y
  const sched = createIncrementalScheduler({
    graph,
    recompute: (id) => (id === 'X'
      ? { writes: [], actualDeps: [dep('page', ['user', 'role'])] }
      : { writes: [] }),
  });
  const report = sched.propagate([wp(['foo'])]);
  // X 经 dynamic 扩大命中；补边前 invalidate(page,[]) 把 Y 拉进队列（宁可扩大不能漏报）
  assert.deepEqual(report.processed, ['X', 'Y']);
  assert.equal(report.supplemented, 1);
});

test('补边成环 fail-closed：记录拒绝、旧登记保留、传播不中断', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'X', [dep('page', ['a'])], [wp(['b'])]);
  const sched = createIncrementalScheduler({
    graph,
    // X 补边后读自己写的 b → 自环 X > X，register 整批拒绝
    recompute: () => ({ writes: [wp(['b'])], actualDeps: [dep('page', ['b'])] }),
  });
  const report = sched.propagate([wp(['a'])]);
  assert.deepEqual(report.processed, ['X']);
  assert.equal(report.supplemented, 0);
  assert.equal(report.cycleRejections.length, 1);
  assert.equal(report.cycleRejections[0].expressionId, 'X');
  assert.equal(report.cycleRejections[0].cyclePath, 'X > X');
  // 旧登记保留：page.a 的读者仍是 X
  assert.deepEqual(graph.dependentsOf('page', ['a']), ['X']);
});

test('上限闸：链长超 maxRecomputes → RangeError（宿主违约 fail-closed）', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'A', [dep('page', ['p0'])], [wp(['p1'])]);
  reg(graph, 'B', [dep('page', ['p1'])], [wp(['p2'])]);
  reg(graph, 'C', [dep('page', ['p2'])]);
  const writesBy: Record<string, DataPath[]> = { A: [wp(['p1'])], B: [wp(['p2'])], C: [] };
  const sched = createIncrementalScheduler({ graph, recompute: (id) => ({ writes: writesBy[id] }), maxRecomputes: 2 });
  assert.throws(() => sched.propagate([wp(['p0'])]), RangeError);
});

test('轮生命周期：propagate 后轮已关闭，轮外 invalidate 恢复无抑制', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'A', [dep('page', ['p0'])]);
  const sched = createIncrementalScheduler({ graph, recompute: () => ({ writes: [] }) });
  assert.deepEqual(sched.propagate([wp(['p0'])]).processed, ['A']);
  // 轮外：同一路径再 invalidate 仍返回 A（无跨轮抑制）
  assert.deepEqual(graph.invalidate('page', ['p0']), ['A']);
});

test('空入参 = 空轮；recompute 抛出原样上抛且轮状态不泄漏', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'A', [dep('page', ['p0'])]);
  const sched = createIncrementalScheduler({ graph, recompute: () => ({ writes: [] }) });
  const empty = sched.propagate([]);
  assert.deepEqual(empty.processed, []);
  assert.equal(empty.supplemented, 0);
  const boom = createIncrementalScheduler({
    graph,
    recompute: () => { throw new Error('host failure'); },
  });
  assert.throws(() => boom.propagate([wp(['p0'])]), /host failure/);
  // finally endRound：轮外 invalidate 不受泄漏轮状态抑制
  assert.deepEqual(graph.invalidate('page', ['p0']), ['A']);
});

test('invalidateMany 直测：并集 + 拓扑 + 轮内抑制（与单条 invalidate 共享 roundReturned）', () => {
  const graph = createDependencyGraph('t-s');
  reg(graph, 'B', [dep('page', ['p1'])], [wp(['p2'])]);
  reg(graph, 'C', [dep('page', ['p2'])]);
  graph.beginRound();
  assert.deepEqual(graph.invalidateMany([wp(['p2']), wp(['p1'])]), ['B', 'C']);
  assert.deepEqual(graph.invalidateMany([wp(['p1'])]), []); // 轮内已返回
  assert.deepEqual(graph.invalidate('page', ['p1']), []); // 单条同口径
  graph.endRound();
  assert.deepEqual(graph.invalidateMany([wp(['p1'])]), ['B']);
});

test('装配拒绝：maxRecomputes 非正整数 → RangeError；缺 recompute/graph → TypeError', () => {
  const graph = createDependencyGraph('t-s');
  for (const bad of [0, -1, 1.5]) {
    assert.throws(
      () => createIncrementalScheduler({ graph, recompute: () => ({ writes: [] }), maxRecomputes: bad }),
      RangeError, String(bad),
    );
  }
  assert.throws(() => createIncrementalScheduler({ graph } as never), TypeError);
  assert.throws(() => createIncrementalScheduler({ recompute: () => ({ writes: [] }) } as never), TypeError);
});

test('租户隔离：两图两调度器互不共享边与队列（§8.3 规则 5）', () => {
  const g1 = createDependencyGraph('t-1');
  const g2 = createDependencyGraph('t-2');
  reg(g1, 'A', [dep('page', ['p0'])]);
  const s1 = createIncrementalScheduler({ graph: g1, recompute: () => ({ writes: [] }) });
  const s2 = createIncrementalScheduler({ graph: g2, recompute: () => ({ writes: [] }) });
  assert.deepEqual(s1.propagate([wp(['p0'])]).processed, ['A']);
  assert.deepEqual(s2.propagate([wp(['p0'])]).processed, []); // g2 无登记
});