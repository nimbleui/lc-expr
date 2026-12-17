/**
 * 异步运行时测试（§10.2 / §5.3 evaluateAsync / T2-ASYNC 口径）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider } from '@lowcode-expr/core';
import type { CapabilityGrant, FunctionDefinition } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();
const fns = registry.definitions.map(d => d.name);

const policy = {
  tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page'],
  allowedFunctions: [...fns, 'readUser', 'slowRead'],
  allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-1', profile: 'async-read',
  namespaces: ['page'], functions: policy.allowedFunctions, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};

function asyncFn(name: string, delayMs: number, value: number): FunctionDefinition {
  return {
    name, version: '1.0.0', description: 'async stub', category: 'test',
    params: [{ name: 'id', type: { kind: 'any' }, required: true }],
    returns: { kind: 'primitive', name: 'number' },
    pure: false, async: true, trust: 'platform',
    allowedProfiles: ['async-read'], requiredCapabilities: [], cost: 1,
    execute: () => new Promise(resolve => setTimeout(() => resolve(value), delayMs)),
  };
}

function makeEngine(extra: FunctionDefinition[], limits?: Record<string, number>, clock?: () => number) {
  let builder = registerStandardFunctions();
  for (const f of extra) {
    const r = builder.register(f);
    assert.equal(r.ok, true);
  }
  const reg = builder.buildSnapshot();
  const scope = snapshotProvider({ values: { page: { id: 7 } }, versions: { page: 1 } });
  const engine = createExpressionEngine({
    languageVersion: '1.0', registry: reg,
    policy: { ...policy, allowedFunctions: [...policy.allowedFunctions, ...extra.map(f => f.name)] },
    scope, limits, clock,
  });
  return { engine, scope };
}

function ctxFor(engine: ReturnType<typeof makeEngine>['engine'], scope: ReturnType<typeof makeEngine>['scope'], artifact: import('@lowcode-expr/core').CompiledExpression, expressionId: string, limitsOverride?: Record<string, number>) {
  return engine.createContext({
    profile: 'async-read', grant, scope,
    expression: { ...artifact, expressionId },
    traceId: 't', tenantId: 't-1',
    limitsOverride,
  });
}

test('evaluateAsync：await readUser 正常解包', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 5, 42)]);
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'e1' });
  assert.equal(c.success, true, c.diagnostics.map(d => d.code).join(','));
  if (!c.artifact) return;
  const ctx = ctxFor(engine, scope, c.artifact, 'e1');
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = await engine.evaluateAsync(c.artifact, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, 42);
});

test('evaluateSync 遇异步函数 → ASYNC_NOT_ALLOWED（§10.1）', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 5, 42)]);
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'e2' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = ctxFor(engine, scope, c.artifact, 'e2');
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'ASYNC_NOT_ALLOWED');
});

test('后到执行取代前者：旧结果 canCommit=false 被丢弃（规则 4/9）', async () => {
  const { engine, scope } = makeEngine([asyncFn('slowRead', 60, 1), asyncFn('readUser', 5, 2)]);
  const c1 = engine.compile('await slowRead(page.id)', { profile: 'async-read', expressionId: 'same' });
  const c2 = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'same' });
  assert.equal(c1.success, true);
  assert.equal(c2.success, true);
  if (!c1.artifact || !c2.artifact) return;
  const ctx1 = ctxFor(engine, scope, c1.artifact, 'same');
  const ctx2 = ctxFor(engine, scope, c2.artifact, 'same');
  assert.equal(ctx1.ok, true);
  assert.equal(ctx2.ok, true);
  if (!ctx1.ok || !ctx2.ok) return;
  const p1 = engine.evaluateAsync(c1.artifact, ctx1.value);
  const p2 = engine.evaluateAsync(c2.artifact, ctx2.value);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.value, 2);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.error.code, 'CANCELLED');
});

test('任务额度收紧到 0 → ASYNC_BUDGET_EXCEEDED（规则 2，进程层）', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 5, 1)], { maxAsyncTasks: 0 });
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'cap0' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = ctxFor(engine, scope, c.artifact, 'cap0');
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = await engine.evaluateAsync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'ASYNC_BUDGET_EXCEEDED');
});

test('超过并发上限的任务排队后仍完成（规则 2，9 执行 > 8 并发）', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 10, 7)]);
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'q' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const results = await Promise.all(Array.from({ length: 9 }, (_, i) => {
    const ctx = ctxFor(engine, scope, c.artifact!, `q-${i}`);
    assert.equal(ctx.ok, true);
    if (!ctx.ok) throw new Error('ctx');
    return engine.evaluateAsync(c.artifact!, ctx.value);
  }));
  for (const r of results) {
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.value, 7);
  }
});

test('超时先 abort 再返回 TIMEOUT（规则 1）', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 200, 1)]);
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'to' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = ctxFor(engine, scope, c.artifact, 'to', { timeoutMs: 10 });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = await engine.evaluateAsync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'TIMEOUT');
});

test('asyncRuntime 引擎级单例：同引擎两 ctx 同一实例（F-64）', async () => {
  const { engine, scope } = makeEngine([asyncFn('readUser', 1, 1)]);
  const c = engine.compile('await readUser(page.id)', { profile: 'async-read', expressionId: 'iso' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const a = ctxFor(engine, scope, c.artifact, 'iso-a');
  const b = ctxFor(engine, scope, c.artifact, 'iso-b');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  if (!a.ok || !b.ok) return;
  assert.equal(Object.is(a.value.asyncRuntime, b.value.asyncRuntime), true);
});

test('async 函数注册仅允许 async-read Profile（§10.1 注册校验）', () => {
  const builder = registerStandardFunctions();
  const r = builder.register({ ...asyncFn('badAsync', 1, 1), allowedProfiles: ['pure-sync'] });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'REGISTRY_INVALID');
});

/**
 * 直调 ctx.asyncRuntime 而不走 evaluateAsync：把被测面收窄到运行时自己的超时判定。
 * 走 evaluateAsync 的话，假时钟一跳也会让 ctx.budget 的 elapsedMs 越过 timeoutMs，
 * 解释器在节点边界抛的 TIMEOUT 会掩盖"到底是账本还是运行时判到的"，断言就失去归因力。
 * run 回调返回一个手动释放的 Promise，真实定时器因此完全不参与结果。
 */
function fakeClockRuntime(timeoutMs: number) {
  let now = 0;
  const { engine, scope } = makeEngine([], undefined, () => now);
  const c = engine.compile('1', { profile: 'async-read', expressionId: 'fc' });
  assert.equal(c.success, true);
  if (!c.artifact) throw new Error('compile');
  const ctx = ctxFor(engine, scope, c.artifact, 'fc');
  assert.equal(ctx.ok, true);
  if (!ctx.ok) throw new Error('ctx');
  const rt = ctx.value.asyncRuntime;
  rt.begin({ executionId: 'fc', tenantId: 't-1', expressionId: 'fc' });
  let release!: (v: number) => void;
  let seen: AbortSignal | undefined;
  const p = rt.schedule<number>(
    { executionId: 'fc', signal: new AbortController().signal, timeoutMs },
    signal => { seen = signal; return new Promise<number>(res => { release = res; }); },
  );
  return { p, release: (v: number) => release(v), advance: (ms: number) => { now += ms; }, signal: () => seen, rt };
}

test('异步超时的时间源是注入时钟：假时钟推过 deadline 即 TIMEOUT，且先 abort（规则 1）', async () => {
  const h = fakeClockRuntime(100);
  h.advance(1000);            // 真实定时器（100ms）远未到点，只有注入时钟越过了 deadline
  h.release(42);
  const r = await h.p;
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'TIMEOUT');
  assert.equal(h.signal()?.aborted, true);   // 先中断再返回，不得只返回不中断
  h.rt.end('fc');
});

test('正对照：假时钟未越过 deadline 时同一任务正常解包、signal 不被 abort', async () => {
  const h = fakeClockRuntime(100);
  h.advance(99);              // 差一毫秒不到阈值（判定式是 >=，99 < 100）
  h.release(42);
  const r = await h.p;
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, 42);
  assert.equal(h.signal()?.aborted, false);
  h.rt.end('fc');
});

test('假时钟冻结时真实定时器到点也不误杀：setTimeout 只是唤醒，不是权威', async () => {
  const h = fakeClockRuntime(5);
  await new Promise(r => setTimeout(r, 30));   // 真实时间已越过 5ms 唤醒点，注入时钟仍是 0
  h.release(7);
  const r = await h.p;
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, 7);
  assert.equal(h.signal()?.aborted, false);
  h.rt.end('fc');
});

test('宿主取消撤提交权：canCommit 由 true 转 false（规则 9 的 cancelled 写入点）', async () => {
  const { engine, scope } = makeEngine([]);
  const c = engine.compile('1', { profile: 'async-read', expressionId: 'cx' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  const ctx = ctxFor(engine, scope, c.artifact, 'cx');
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const rt = ctx.value.asyncRuntime;
  const eid = ctx.value.executionId;
  rt.begin({ executionId: eid, tenantId: 't-1', expressionId: 'cx' });
  assert.equal(rt.canCommit(eid), true);        // 正对照：未取消时确有提交权
  const ac = new AbortController();
  let release!: (v: number) => void;
  const p = rt.schedule<number>(
    { executionId: eid, signal: ac.signal, timeoutMs: 1000 },
    () => new Promise<number>(res => { release = res; }),
  );
  ac.abort();                                    // 宿主取消 → onExternalAbort → markCancelled
  assert.equal(rt.canCommit(eid), false);
  release(1);
  const r = await p;
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'CANCELLED');   // 取消不得被误归因为 TIMEOUT
  rt.end(eid);
});

test('排队期间被取消：pump 的放弃分支同样撤提交权（该任务从未 start）', async () => {
  const { engine, scope } = makeEngine([]);
  const c = engine.compile('1', { profile: 'async-read', expressionId: 'qx' });
  assert.equal(c.success, true);
  if (!c.artifact) return;
  // 执行层并发收紧到 1，第二条任务必然入 FIFO 队列（进程层仍是 8，不能靠引擎级 limits 收紧异步额度）
  const ctx = ctxFor(engine, scope, c.artifact, 'qx', { maxAsyncConcurrency: 1 });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const rt = ctx.value.asyncRuntime;
  // executionId 必须取 createContext 现产的那一枚：registerExecution 按它登记执行层额度，
  // 自造字面量会让 limitsOf 回落到引擎级 limits，收紧到 1 的并发判定根本不起作用
  const eid = ctx.value.executionId;
  rt.begin({ executionId: eid, tenantId: 't-1', expressionId: 'qx' });
  let releaseA!: (v: number) => void;
  const pA = rt.schedule<number>(
    { executionId: eid, signal: new AbortController().signal, timeoutMs: 1000 },
    () => new Promise<number>(res => { releaseA = res; }),
  );
  const acB = new AbortController();
  const pB = rt.schedule<number>(
    { executionId: eid, signal: acB.signal, timeoutMs: 1000 },
    () => Promise.resolve(2),
  );
  acB.abort();                 // 排队期间取消：走不到 start 的两个写入点，只能由 pump 补
  releaseA(1);                 // 让出额度 → pump 出队 B → 放弃分支
  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, false);
  if (!rB.ok) assert.equal(rB.error.code, 'CANCELLED');
  assert.equal(rt.canCommit(eid), false);
  rt.end(eid);
});