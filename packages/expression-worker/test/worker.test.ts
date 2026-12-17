/**
 * 批 5 测试：expression-worker（§7.6.1 约束 1~8，T2-WORKER-01~09 逐条映射）。
 * 真实通道对承载端到端；假 Worker/假宿主承载「对端违规」方向（入站复校的判定方是接收侧）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPILER_VERSION, CORE_VERSION, RUNTIME_VERSION, contextFingerprintOf, createExpressionEngine,
  freezePolicySnapshot, makeError, normalizeContextValue, snapshotProvider,
} from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExecutionLimits, ExpressionEngine, SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import {
  createChannelPair, createExpressionWorker, createWorkerHost, PROTOCOL_VERSION,
} from '@lowcode-expr/worker';
import type { WorkerMessage, WorkerChannel } from '@lowcode-expr/worker';

const SCHEMAS: Record<string, TypeRef | null> = { page: null, form: null, api: null };

/** 分片装配：宿主侧先过 §7.2.1 规范化（null 原型 + 冻结），与真实 Provider 取值同形。 */
const norm = (v: unknown) => normalizeContextValue(v, LIMITS);

function makePolicy(): SecurityPolicy {
  return {
    tenantId: 't1', userId: 'platform', permissions: [],
    allowedNamespaces: ['page', 'form', 'api'],
    allowedFunctions: registerStandardFunctions().buildSnapshot().definitions.map((d) => d.name),
    allowedProperties: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
    ],
    maxExecutionTime: 50, policyVersion: 'p1',
  };
}

function makeHostEngine(): ExpressionEngine {
  const registry = registerStandardFunctions().buildSnapshot();
  return createExpressionEngine({
    languageVersion: '1.0.0', registry, policy: makePolicy(),
    scope: snapshotProvider({ values: { page: {}, form: {}, api: {} }, versions: {} }),
  });
}

function makeGrant(profile: CapabilityGrant['profile'] = 'transform'): CapabilityGrant {
  return {
    subjectId: 'u1', tenantId: 't1', profile,
    namespaces: ['page', 'form'], functions: [], capabilities: [],
    propertyRules: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
    ],
    policyVersion: 'p1',
  };
}

function schemasScope() {
  return snapshotProvider({ values: { page: {}, form: {}, api: {} }, versions: {} });
}

function makeInit(engine: ExpressionEngine, overrides: Partial<Extract<WorkerMessage, { type: 'init' }>> = {}): WorkerMessage {
  const snap = freezePolicySnapshot(engine.options.policy as SecurityPolicy);
  return {
    type: 'init', protocolVersion: PROTOCOL_VERSION,
    coreVersion: CORE_VERSION, languageVersion: engine.options.languageVersion,
    compilerVersion: COMPILER_VERSION, runtimeVersion: RUNTIME_VERSION,
    registryFingerprint: engine.options.registry.fingerprint,
    policyFingerprint: snap.fingerprint,
    contextFingerprint: contextFingerprintOf(schemasScope()),
    policy: snap, schemas: SCHEMAS,
    ...overrides,
  };
}

function setup(workerOpts: Partial<Parameters<typeof createExpressionWorker>[1]> = {}) {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const audits: Array<Record<string, string | number | boolean>> = [];
  const worker = createExpressionWorker(pair.worker, {
    tenantId: 't1', languageVersion: '1.0.0', onAudit: (e) => audits.push(e), ...workerOpts,
  });
  const host = createWorkerHost(pair.host, {
    engine, tenantId: 't1', schemas: SCHEMAS,
    dataScope: snapshotProvider({ values: { page: { user: { age: 20 } }, form: { extra: 5 }, api: {} }, versions: {} }),
    onAudit: (e) => audits.push(e),
  });
  return { engine, pair, worker, host, audits };
}

const ZERO_STATS = {
  steps: 1, functionCalls: 0, functionCost: 0, callbackInvocations: 0,
  contextReads: 1, materializedBytes: 1, maxDepthReached: 1, elapsedMs: 1, cacheHit: 'none' as const,
};

/** 假 Worker：手工回 ready / 按脚本回 result（承载对端违规方向）。 */
function fakeWorker(channel: WorkerChannel, opts: {
  ready?: Partial<Extract<WorkerMessage, { type: 'ready'; ok: true }>> | { ok: false; code: string };
  onEval?: (msg: Extract<WorkerMessage, { type: 'eval' }>, post: (m: WorkerMessage) => void) => void;
} = {}) {
  const evals: Array<Extract<WorkerMessage, { type: 'eval' }>> = [];
  channel.onMessage((msg) => {
    if (msg.type === 'init') {
      const ready = opts.ready ?? {};
      if ('ok' in ready && ready.ok === false) {
        channel.post({ type: 'ready', ok: false, code: ready.code as 'WORKER_PROTOCOL_MISMATCH' });
      } else {
        channel.post({
          type: 'ready', ok: true, protocolVersion: '1', coreVersion: CORE_VERSION,
          runtimeVersion: RUNTIME_VERSION, registryFingerprint: '', ...(ready as object),
        } as WorkerMessage);
      }
    } else if (msg.type === 'eval') {
      evals.push(msg);
      opts.onEval?.(msg, (m) => channel.post(m));
    }
  });
  return { evals };
}

// ---------- 握手与版本轴（T2-WORKER-01/06/07/08） ----------

test('握手成功 + eval 端到端：wire 产物过九项重校验，值回传（正对照）', async () => {
  const { engine, pair, host, worker } = setup();
  assert.deepEqual(await host.handshake(), { ok: true, value: undefined });
  const compiled = engine.compile('page.user.age', { profile: 'transform', expressionId: 'w-1' });
  assert.equal(compiled.success, true);
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: norm({ user: { age: 20 } }) }, traceId: 'tr-w1' });
  assert.deepEqual(await result, { ok: true, value: 20 });
  host.dispose(); worker.dispose();
});

test('对象字面量产物 wire 往返：EncodedLiteral 形态跨边界不降解（T1-ROUND 同形）', async () => {
  const { engine, host, worker } = setup();
  await host.handshake();
  const compiled = engine.compile('{ a: 1, b: "x" }', { profile: 'transform' });
  assert.equal(compiled.success, true);
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr-w2' });
  const out = await result;
  assert.equal(out.ok, true);
  if (out.ok) assert.deepEqual(JSON.parse(JSON.stringify(out.value)), { a: 1, b: 'x' });
  host.dispose(); worker.dispose();
});

test('init 缺 policy → WORKER_PROTOCOL_MISMATCH，不降级继续握手（F-59 fail-open 禁令）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const ready = new Promise<WorkerMessage>((res) => pair.host.onMessage((m) => { if (m.type === 'ready') res(m); }));
  const init = makeInit(engine) as Extract<WorkerMessage, { type: 'init' }>;
  delete (init as { policy?: unknown }).policy;
  pair.host.post(init);
  const r = await ready;
  assert.equal(r.type === 'ready' && r.ok === false && r.code, 'WORKER_PROTOCOL_MISMATCH');
  worker.dispose();
});

test('init 缺 runtimeVersion → WORKER_PROTOCOL_MISMATCH（缺省不等于旧语义，T2-WORKER-07）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const ready = new Promise<WorkerMessage>((res) => pair.host.onMessage((m) => { if (m.type === 'ready') res(m); }));
  const init = makeInit(engine) as Extract<WorkerMessage, { type: 'init' }>;
  delete (init as { runtimeVersion?: unknown }).runtimeVersion;
  pair.host.post(init);
  const r = await ready;
  assert.equal(r.type === 'ready' && r.ok === false && r.code, 'WORKER_PROTOCOL_MISMATCH');
  worker.dispose();
});

test('init.runtimeVersion 与 bundle 常量不等 → VERSION_MISMATCH 且停止接受 eval（两侧都比）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const msgs: WorkerMessage[] = [];
  pair.host.onMessage((m) => msgs.push(m));
  pair.host.post(makeInit(engine, { runtimeVersion: '0.9.0' }));
  await new Promise((r) => setTimeout(r, 5));
  const ready = msgs.find((m) => m.type === 'ready');
  assert.equal(ready?.type === 'ready' && ready.ok === false && ready.code, 'VERSION_MISMATCH');
  const compiled = engine.compile('1', { profile: 'transform' });
  pair.host.post({ type: 'eval', id: 99, artifact: compiled.artifact!, grant: makeGrant(), limits: LIMITS, chunks: {}, deadlineAt: Date.now() + 1000, traceId: 'tr' });
  await new Promise((r) => setTimeout(r, 5));
  const refused = msgs.find((m) => m.type === 'result' && m.id === 99);
  assert.equal(refused?.type === 'result' && refused.ok === false && refused.error.code, 'WORKER_PROTOCOL_MISMATCH');
  worker.dispose();
});

const LIMITS: ExecutionLimits = {
  maxSourceLength: 4000, maxTokenCount: 2048, maxAstNodes: 1024, maxDepth: 64, maxSteps: 20000,
  maxFunctionCalls: 256, maxFunctionCost: 1024, maxCallbackInvocations: 20000, maxContextReads: 2048,
  maxMaterializedBytes: 4 * 1024 * 1024, maxSnapshotBytes: 512 * 1024, maxArrayLength: 50000,
  maxObjectProperties: 512, maxStringLength: 200000, maxTemplateSlots: 32, maxPatternLength: 256,
  maxGlobSegments: 16, maxTraceEvents: 512, timeoutMs: 50, maxAsyncConcurrency: 0, maxAsyncTasks: 0,
};

test('policy.fingerprint 重算不一致 → VERSION_MISMATCH（F-59 本体重算，不采信自述）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const ready = new Promise<WorkerMessage>((res) => pair.host.onMessage((m) => { if (m.type === 'ready') res(m); }));
  const init = makeInit(engine) as Extract<WorkerMessage, { type: 'init' }>;
  init.policy = { ...init.policy, fingerprint: 'f'.repeat(64) };
  pair.host.post(init);
  const r = await ready;
  assert.equal(r.type === 'ready' && r.ok === false && r.code, 'VERSION_MISMATCH');
  worker.dispose();
});

test('coreVersion 不等而语义全同 → 握手成功 + 差异进审计（F-72 包轴不拒绝，T2-WORKER-08③）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const audits: Array<Record<string, string | number | boolean>> = [];
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0', onAudit: (e) => audits.push(e) });
  const ready = new Promise<WorkerMessage>((res) => pair.host.onMessage((m) => { if (m.type === 'ready') res(m); }));
  pair.host.post(makeInit(engine, { coreVersion: '9.9.9' }));
  const r = await ready;
  assert.equal(r.type === 'ready' && r.ok, true);
  assert.equal(audits.some((a) => a.kind === 'core-version-diff' && a.remoteCoreVersion === '9.9.9'), true);
  worker.dispose();
});

test('contextFingerprint / registryFingerprint 不一致各拒一例（T2-WORKER-08①②分轴）', async () => {
  const engine = makeHostEngine();
  for (const overrides of [{ contextFingerprint: 'a'.repeat(64) }, { registryFingerprint: 'b'.repeat(64) }]) {
    const pair = createChannelPair();
    const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
    const ready = new Promise<WorkerMessage>((res) => pair.host.onMessage((m) => { if (m.type === 'ready') res(m); }));
    pair.host.post(makeInit(engine, overrides));
    const r = await ready;
    assert.equal(r.type === 'ready' && r.ok === false && r.code, 'VERSION_MISMATCH');
    worker.dispose();
  }
});

test('主线程第二道比对：ready.runtimeVersion 与本地常量不等 → 不发 eval（F-67）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  fakeWorker(pair.worker, { ready: { runtimeVersion: '0.9.0', registryFingerprint: engine.options.registry.fingerprint } });
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope() });
  const hs = await host.handshake();
  assert.equal(hs.ok, false);
  if (!hs.ok) assert.equal(hs.error.code, 'VERSION_MISMATCH');
  const compiled = engine.compile('1', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr' });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'WORKER_PROTOCOL_MISMATCH');
  host.dispose();
});

test('ready ok:false 原样上抛；未握手 evaluate 拒绝（前置门）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  fakeWorker(pair.worker, { ready: { ok: false, code: 'WORKER_PROTOCOL_MISMATCH' } });
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope() });
  const compiled = engine.compile('1', { profile: 'transform' });
  const before = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr' });
  assert.equal((await before.result).ok, false); // 未握手
  const hs = await host.handshake();
  assert.equal(hs.ok, false);
  if (!hs.ok) assert.equal(hs.error.code, 'WORKER_PROTOCOL_MISMATCH');
  host.dispose();
});

// ---------- 租户与字节上限（T2-WORKER-02/05，规则 2/§7.7） ----------

test('跨租户 grant → ACCESS_DENIED（租户 A 引擎不跑租户 B grant）', async () => {
  const { engine, host, worker } = setup();
  await host.handshake();
  const compiled = engine.compile('page.user.age', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: { ...makeGrant(), tenantId: 't2' }, chunks: { page: norm({ user: { age: 20 } }) }, traceId: 'tr' });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'ACCESS_DENIED');
  host.dispose(); worker.dispose();
});

test('分片上限 N/N+1 边界：接收侧自身装配值判定，超限不截断（F-65）', async () => {
  const chunk = norm({ user: { age: 20 } });
  const { canonicalBytes } = await import('@lowcode-expr/core');
  const bytes = canonicalBytes(chunk);
  for (const [limit, expectOk] of [[bytes, true], [bytes - 1, false]] as const) {
    const { engine, host, worker } = setup({ maxWorkerChunkBytes: limit });
    await host.handshake();
    const compiled = engine.compile('page.user.age', { profile: 'transform' });
    const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: chunk }, traceId: 'tr' });
    const out = await result;
    assert.equal(out.ok, expectOk, `limit=${limit}`);
    if (!out.ok && !expectOk) assert.equal(out.error.code, 'WORKER_RESULT_TOO_LARGE');
    host.dispose(); worker.dispose();
  }
});

test('整条上限：接收侧超限整条拒绝；发起侧提前失败同码（规则 2 两侧不要求同值）', async () => {
  // 阈值动态取：init 恰好能过、eval 必然超（避免装配期 worker-limits-inverted：
  // 缺省 chunk 4MB 会大于收紧后的整条上限，两侧必须一起收紧）
  const probe = makeHostEngine();
  const { canonicalBytes } = await import('@lowcode-expr/core');
  const initBytes = canonicalBytes(makeInit(probe));
  const limit = initBytes + 10;
  const { engine, host, worker } = setup({ maxWorkerMessageBytes: limit, maxWorkerChunkBytes: limit });
  const hs = await host.handshake();
  assert.equal(hs.ok, true); // init 在限内
  const compiled = engine.compile('page.user.age', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: norm({ user: { age: 20 } }) }, traceId: 'tr' });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'WORKER_RESULT_TOO_LARGE');
  host.dispose(); worker.dispose(); probe.dispose();
});

test('判定权不在对端：eval.limits 声明更宽，Worker 自身收紧仍生效（F-65 理由②）', async () => {
  const { engine, host, worker } = setup({ limits: { maxSteps: 3 } });
  await host.handshake();
  const compiled = engine.compile('1+1+1+1+1+1+1+1', { profile: 'transform' });
  assert.equal(compiled.success, true);
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr', limits: LIMITS });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'EXECUTION_LIMIT');
  host.dispose(); worker.dispose();
});

test('分片入站值模型复校：带原型对象 → INVALID_EXPRESSION_VALUE（边界表 §9.1 约束）', async () => {
  const { engine, host, worker } = setup();
  await host.handshake();
  const compiled = engine.compile('page.user.age', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: { user: { age: 20 } } as unknown as never }, traceId: 'tr' });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.error.code, 'INVALID_EXPRESSION_VALUE');
    assert.equal(out.error.details?.reason, 'value-model');
  }
  host.dispose(); worker.dispose();
});

// ---------- 入站复校（T2-WORKER-09，约束 8 六条处置） ----------

async function hostileResultCase(build: (msg: Extract<WorkerMessage, { type: 'eval' }>, post: (m: WorkerMessage) => void) => void) {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const audits: Array<Record<string, string | number | boolean>> = [];
  fakeWorker(pair.worker, {
    ready: { registryFingerprint: engine.options.registry.fingerprint },
    onEval: build,
  });
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope(), onAudit: (e) => audits.push(e) });
  await host.handshake();
  const compiled = engine.compile('page.user.age', { profile: 'transform' });
  const { id, result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: { user: { age: 20 } } }, traceId: 'tr' });
  const out = await result;
  return { out, pair, audits, id, host };
}

test('入站值面五类非法 → INVALID_EXPRESSION_VALUE 整条丢弃 + 四键 details（T2-WORKER-09①）', async () => {
  const badValues: unknown[] = [
    { user: { age: 20 } },                    // 带原型对象
    Object.create(null, { f: { value: () => 1, enumerable: true } }), // 函数属性
    [1, , 3],                                 // 数组空洞（length 3 自有键 2）
    NaN,                                      // 非有限数
    new Array(50001).fill(0),                 // 超 eval.limits.maxArrayLength
  ];
  for (const bad of badValues) {
    const { out, pair, audits, host } = await hostileResultCase((msg, post) => {
      post({ type: 'result', id: msg.id, ok: true, value: bad as never, stats: { ...ZERO_STATS } });
    });
    assert.equal(out.ok, false);
    if (!out.ok) {
      assert.equal(out.error.code, 'INVALID_EXPRESSION_VALUE');
      assert.deepEqual(out.error.details, { boundary: 'worker', direction: 'inbound', field: 'value', reason: 'value-model' });
      assert.equal(out.error.span, undefined); // 规则 9 第 1 级：Worker 边界省略 span
    }
    assert.equal(pair.terminated(), false); // 处置 6：不 terminate 实例
    assert.equal(audits.some((a) => a.kind === 'inbound-violation'), true); // 违规进审计
    host.dispose();
  }
});

test('入站读数面：九项逐项越上限/非法域独立可达；elapsedMs 越 timeoutMs 必须接受（T2-WORKER-09②）', async () => {
  const pairs: Array<[keyof typeof ZERO_STATS, unknown]> = [
    ['steps', LIMITS.maxSteps + 1], ['functionCalls', LIMITS.maxFunctionCalls + 1],
    ['functionCost', LIMITS.maxFunctionCost + 1], ['callbackInvocations', LIMITS.maxCallbackInvocations + 1],
    ['contextReads', LIMITS.maxContextReads + 1], ['materializedBytes', LIMITS.maxMaterializedBytes + 1],
    ['maxDepthReached', LIMITS.maxDepth + 1],
  ];
  for (const [field, bad] of pairs) {
    const { out, host } = await hostileResultCase((msg, post) => {
      post({ type: 'result', id: msg.id, ok: true, value: 20, stats: { ...ZERO_STATS, [field]: bad } as never });
    });
    assert.equal(out.ok, false, String(field));
    if (!out.ok) {
      assert.equal(out.error.code, 'INVALID_EXPRESSION_VALUE');
      assert.equal(out.error.details?.field, field);
      assert.equal(out.error.details?.reason, 'stats-range');
    }
    host.dispose();
  }
  // 非法域：负数 / NaN / cacheHit='parse'（两枚 cacheHit 不混用，⑦）
  for (const bad of [{ steps: -1 }, { steps: NaN }, { cacheHit: 'parse' }, { elapsedMs: -0.5 }]) {
    const { out, host } = await hostileResultCase((msg, post) => {
      post({ type: 'result', id: msg.id, ok: true, value: 20, stats: { ...ZERO_STATS, ...bad } as never });
    });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.error.details?.reason, 'stats-range');
    host.dispose();
  }
  // 正对照：elapsedMs 大于 timeoutMs 而其余合法 → 必须接受（墙钟越界仍正常返回是合法路径）
  const { out, host } = await hostileResultCase((msg, post) => {
    post({ type: 'result', id: msg.id, ok: true, value: 20, stats: { ...ZERO_STATS, elapsedMs: LIMITS.timeoutMs + 1000 } });
  });
  assert.deepEqual(out, { ok: true, value: 20 });
  host.dispose();
});

test('入站 error 分支：码越集合 → WORKER_PROTOCOL_MISMATCH；details 非标量 → INVALID_EXPRESSION_VALUE（④分码）', async () => {
  const structural = await hostileResultCase((msg, post) => {
    post({ type: 'result', id: msg.id, ok: false, error: { code: 'NOT_A_CODE', message: 'x', phase: 'execute', retryable: false } as never });
  });
  assert.equal(structural.out.ok, false);
  if (!structural.out.ok) assert.equal(structural.out.error.code, 'WORKER_PROTOCOL_MISMATCH');
  structural.host.dispose();

  const content = await hostileResultCase((msg, post) => {
    post({ type: 'result', id: msg.id, ok: false, error: makeError('EXECUTION_LIMIT', 'execute', 'x', { details: { nested: { a: 1 } as never } }) });
  });
  assert.equal(content.out.ok, false);
  if (!content.out.ok) assert.equal(content.out.error.code, 'INVALID_EXPRESSION_VALUE');
  content.host.dispose();

  // 正对照：合法 error 原样上抛（不重放、不降级重算）
  const legit = await hostileResultCase((msg, post) => {
    post({ type: 'result', id: msg.id, ok: false, error: makeError('EXECUTION_LIMIT', 'execute', 'steps exceeded') });
  });
  assert.equal(legit.out.ok, false);
  if (!legit.out.ok) assert.equal(legit.out.error.code, 'EXECUTION_LIMIT');
  assert.equal(legit.pair.terminated(), false);
  legit.host.dispose();
});

// ---------- 读 RPC / 取消 / 崩溃 / 超时（规则 3/4/5，RemoteScopeProvider） ----------

test('读 RPC 预取轮：分片外路径经请求-响应取回，执行内 memo 只读一次（边界表）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  let hostReads = 0;
  const dataScope = snapshotProvider({ values: { page: { user: { age: 20 } }, form: { extra: 5 }, api: {} }, versions: {} });
  const countingScope = { ...dataScope, read: (ns: string, p: readonly (string | number)[]) => { hostReads++; return dataScope.read(ns, p); } };
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: countingScope });
  await host.handshake();
  const compiled = engine.compile('page.user.age + form.extra', { profile: 'transform' });
  assert.equal(compiled.success, true);
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: norm({ user: { age: 20 } }) }, traceId: 'tr-rpc' });
  assert.deepEqual(await result, { ok: true, value: 25 });
  assert.equal(hostReads, 1); // form.extra 只读一次（预取轮缓存命中，真执行零未命中）
  host.dispose(); worker.dispose();
});

test('read 应答入站复校：带原型值 → 该次读取按 error 失败，不回退 undefined（约束 8 对称义务）', async () => {
  // 映射链：Worker 复校违规 → ProviderRead{status:'error',code:'INVALID_EXPRESSION_VALUE'} →
  // core readPath 的冻结映射（UNSAFE_PROPERTY 原样、其余 RUNTIME_ERROR）→ 最终 RUNTIME_ERROR。
  // 关键负断言：不得回退 undefined/null 让求值"成功"（§9.1 规则 1 静默降级禁令）。
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const msgs: WorkerMessage[] = [];
  pair.host.onMessage((m) => {
    msgs.push(m);
    if (m.type === 'read') {
      pair.host.post({ type: 'result', id: m.id, ok: true, value: { polluted: true } as never, stats: { ...ZERO_STATS } });
    }
  });
  pair.host.post(makeInit(engine));
  await new Promise((r) => setTimeout(r, 5));
  const compiled = engine.compile('form.extra', { profile: 'transform' });
  pair.host.post({ type: 'eval', id: 7, artifact: compiled.artifact!, grant: makeGrant(), limits: LIMITS, chunks: {}, deadlineAt: Date.now() + 5000, traceId: 'tr' });
  await new Promise((r) => setTimeout(r, 20));
  const result = msgs.find((m) => m.type === 'result' && m.id === 7);
  assert.equal(result?.type === 'result' && result.ok === false, true);
  if (result?.type === 'result' && !result.ok) {
    assert.equal(result.error.code, 'RUNTIME_ERROR'); // readPath 冻结映射的终态码
  }
  worker.dispose();
});

test('取消传播：进行中 read RPC 立即失败回 CANCELLED（规则 4）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const msgs: WorkerMessage[] = [];
  pair.host.onMessage((m) => msgs.push(m)); // 故意不应答 read
  pair.host.post(makeInit(engine));
  await new Promise((r) => setTimeout(r, 5));
  const compiled = engine.compile('form.extra', { profile: 'transform' });
  pair.host.post({ type: 'eval', id: 8, artifact: compiled.artifact!, grant: makeGrant(), limits: LIMITS, chunks: {}, deadlineAt: Date.now() + 5000, traceId: 'tr' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(msgs.some((m) => m.type === 'read'), true);
  pair.host.post({ type: 'cancel', id: 8 });
  await new Promise((r) => setTimeout(r, 10));
  const result = msgs.find((m) => m.type === 'result' && m.id === 8);
  assert.equal(result?.type === 'result' && result.ok === false && result.error.code, 'CANCELLED');
  worker.dispose();
});

test('崩溃全失败：在飞执行统一 WORKER_UNAVAILABLE（规则 5）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  fakeWorker(pair.worker, { ready: { registryFingerprint: engine.options.registry.fingerprint } }); // 不回 result
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope() });
  await host.handshake();
  const compiled = engine.compile('1', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr' });
  pair.crash();
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'WORKER_UNAVAILABLE');
  host.dispose();
});

test('超时 terminate：deadline 到点 TIMEOUT 且实例被终止、不得重放（规则 3）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  fakeWorker(pair.worker, { ready: { registryFingerprint: engine.options.registry.fingerprint } }); // 不回 result
  const host = createWorkerHost(pair.host, { engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope() });
  await host.handshake();
  const compiled = engine.compile('1', { profile: 'transform' });
  const { result } = host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: {}, traceId: 'tr', deadlineAt: Date.now() + 15 });
  const out = await result;
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error.code, 'TIMEOUT');
  assert.equal(pair.terminated(), true);
  host.dispose();
});

test('Worker 未握手收 eval → WORKER_PROTOCOL_MISMATCH（前置门的接收侧）', async () => {
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const msgs: WorkerMessage[] = [];
  pair.host.onMessage((m) => msgs.push(m));
  const compiled = engine.compile('1', { profile: 'transform' });
  pair.host.post({ type: 'eval', id: 1, artifact: compiled.artifact!, grant: makeGrant(), limits: LIMITS, chunks: {}, deadlineAt: Date.now() + 1000, traceId: 'tr' });
  await new Promise((r) => setTimeout(r, 5));
  const result = msgs.find((m) => m.type === 'result');
  assert.equal(result?.type === 'result' && result.ok === false && result.error.code, 'WORKER_PROTOCOL_MISMATCH');
  worker.dispose();
});

test('分片数组 length 白名单只读属性与 snapshotProvider 同口径（§7.2.2 规则 6，§18.5 四端一致）', async () => {
  const { engine, host, worker } = setup();
  await host.handshake();
  const compiled = engine.compile('page.list.length', { profile: 'transform' });
  assert.equal(compiled.success, true);
  const { result } = host.evaluate(compiled.artifact!, {
    grant: makeGrant(), chunks: { page: norm({ list: [1, 2, 3] }) }, traceId: 'tr-len',
  });
  assert.deepEqual(await result, { ok: true, value: 3 });
  // 负对照：数字下标仍正常、越界仍 missing 折叠为 undefined
  const at = engine.compile('page.list[1]', { profile: 'transform' });
  const outAt = await host.evaluate(at.artifact!, {
    grant: makeGrant(), chunks: { page: norm({ list: [1, 2, 3] }) }, traceId: 'tr-idx',
  }).result;
  assert.deepEqual(outAt, { ok: true, value: 2 });
  host.dispose(); worker.dispose();
});

test('onRemoteStats：合法回包对账面可见 stats，入站违规整条作废时不触发（§18.5 对账钩子）', async () => {
  // 正对照：真实 Worker 回包通过复校 → 钩子收到 steps（只作对账面，不进本端账本）
  const engine = makeHostEngine();
  const pair = createChannelPair();
  const worker = createExpressionWorker(pair.worker, { tenantId: 't1', languageVersion: '1.0.0' });
  const seen: Array<{ steps: number }> = [];
  const host = createWorkerHost(pair.host, {
    engine, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope(),
    onRemoteStats: (s) => seen.push({ steps: s.steps }),
  });
  await host.handshake();
  const compiled = engine.compile('page.user.age', { profile: 'transform' });
  const out = await host.evaluate(compiled.artifact!, { grant: makeGrant(), chunks: { page: norm({ user: { age: 20 } }) }, traceId: 'tr' }).result;
  assert.deepEqual(out, { ok: true, value: 20 });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].steps >= 1);
  host.dispose(); worker.dispose();

  // 负对照：stats 越界 → 整条回包作废，钩子不得看到非法读数
  const engine2 = makeHostEngine();
  const pair2 = createChannelPair();
  fakeWorker(pair2.worker, {
    ready: { registryFingerprint: engine2.options.registry.fingerprint },
    onEval: (msg, post) => post({ type: 'result', id: msg.id, ok: true, value: 20, stats: { ...ZERO_STATS, steps: LIMITS.maxSteps + 1 } }),
  });
  const seen2: number[] = [];
  const host2 = createWorkerHost(pair2.host, {
    engine: engine2, tenantId: 't1', schemas: SCHEMAS, dataScope: schemasScope(),
    onRemoteStats: (s) => seen2.push(s.steps),
  });
  await host2.handshake();
  const compiled2 = engine2.compile('page.user.age', { profile: 'transform' });
  const out2 = await host2.evaluate(compiled2.artifact!, { grant: makeGrant(), chunks: { page: { user: { age: 20 } } }, traceId: 'tr' }).result;
  assert.equal(out2.ok, false);
  if (!out2.ok) assert.equal(out2.error.code, 'INVALID_EXPRESSION_VALUE');
  assert.equal(seen2.length, 0);
  host2.dispose();
});