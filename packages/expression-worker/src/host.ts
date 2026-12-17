/**
 * 主线程侧宿主（§7.6.1 的发起侧义务：规则 1 第二道比对、规则 2 提前失败、规则 3 超时 terminate、
 * 规则 5 崩溃全失败、约束 8 入站复校与六条处置）。
 *
 * 两侧都比、各以本地常量为权威（F-67）：Worker 用 init.runtimeVersion 与自己 bundle 常量比；
 * 主线程用 ready.runtimeVersion 与本地常量比，不一致**不发 eval**——只让一侧比就会出现
 * 「发起侧宣称旧语义、接收侧照办」的降级通道。coreVersion 差异只进审计（F-72 包轴不拒绝）。
 *
 * 入站违规处置（约束 8 六条）：整条消息丢弃（value/stats 任一违规即整条作废）、
 * INVALID_EXPRESSION_VALUE + 四键标量 details、span 省略（Worker 边界，规则 9 第 1 级）、
 * 回传读数不进本端账本（本宿主从不把对端 stats 写进任何 BudgetConsumer）、
 * 不重放不降级重算、不 terminate 实例（违规计数进审计，处置归 §7.7 池化策略）。
 */
import type {
  CapabilityGrant, CompiledExpression, ExecutionLimits, ExecutionStats, ExpressionError, ExpressionValue,
  Result, ScopeProvider, SecurityPolicy, SecurityPolicySnapshot, TypeRef,
} from '@lowcode-expr/core';
import {
  COMPILER_VERSION, CORE_VERSION, RUNTIME_VERSION, ENGINE_BASELINE, ALL_ERROR_CODES,
  canonicalBytes, contextFingerprintOf, effectiveLimits, freezePolicySnapshot, makeError, serializeAst,
} from '@lowcode-expr/core';
import type { ExpressionEngine } from '@lowcode-expr/core';
import type { WorkerChannel, WorkerMessage } from './protocol';
import { checkInboundError, checkInboundStats, checkInboundValue } from './inbound';

/** 宿主装配参数。 */
export interface WorkerHostOptions {
  /** 主线程引擎：registry/policy/languageVersion/limits 的本地权威来源。 */
  readonly engine: ExpressionEngine;
  /** 本宿主绑定的租户（一宿主一 Worker 实例一租户，§7.7 池化隔离的装配面）。 */
  readonly tenantId: string;
  /** 编译面 Schema 镜像（与引擎装配 scope 的 namespaces/schema 同源，D.6 指纹输入）。 */
  readonly schemas: Record<string, TypeRef | null>;
  /** 主线程数据源：应答 Worker 的 read RPC（宿主侧 Provider 读取已经过 §9.1 校验）。 */
  readonly dataScope: ScopeProvider;
  readonly clock?: () => number;
  /** §13.3 审计面（coreVersion 差异、入站违规计数、超限；D.5 脱敏字段）。 */
  readonly onAudit?: (entry: Readonly<Record<string, string | number | boolean>>) => void;
  /**
   * 对端回传 stats 的只读观测钩子（§18.5 四端差分报告 / §13.3 对账面用；可选）。
   * 仅在 `ok: true` 回包通过约束 8 入站复校后调用，入站违规的整条回包不会触发。
   * 读数只作对账，不进本端任何 BudgetConsumer（F-63 对偶："跨界读数不进账"）。
   */
  readonly onRemoteStats?: (stats: Readonly<ExecutionStats>) => void;
}

/** 一次 eval 请求（chunks 由宿主按命名空间分片装配，受 §5.4 规则 3 记账约束）。 */
export interface WorkerEvalRequest {
  readonly grant: CapabilityGrant;
  readonly chunks: Record<string, ExpressionValue>;
  readonly traceId: string;
  /** 缺省按产物 Profile 取生效基线（引擎 limits ∩ 策略 maxExecutionTime）。 */
  readonly limits?: ExecutionLimits;
  /** 缺省 clock() + limits.timeoutMs。 */
  readonly deadlineAt?: number;
}

/** 宿主句柄。evaluate 返回 id + Promise：cancel 用 id，崩溃/超时/违规都经 Promise 的 error 腿。 */
export interface WorkerHost {
  /** 发 init 并等 ready；第二道比对不过 → err（此后 evaluate 一律拒绝）。 */
  handshake(): Promise<Result<void>>;
  evaluate(artifact: CompiledExpression, req: WorkerEvalRequest): { id: number; result: Promise<Result<ExpressionValue>> };
  /** 取消传播（规则 4）：Worker 侧进行中 read RPC 立即失败回 CANCELLED。 */
  cancel(id: number): void;
  /** 终止通道；在飞执行按 WORKER_UNAVAILABLE 收口。 */
  dispose(): void;
}

/** 构造主线程宿主。 */
export function createWorkerHost(channel: WorkerChannel, options: WorkerHostOptions): WorkerHost {
  if (typeof options.tenantId !== 'string' || options.tenantId.length === 0) {
    throw new TypeError('host tenantId must be a non-empty string');
  }
  const clock = options.clock ?? Date.now;
  const audit = options.onAudit ?? (() => {});
  const engine = options.engine;
  const msgLimit = engine.options.maxWorkerMessageBytes ?? ENGINE_BASELINE.maxWorkerMessageBytes;
  const chunkLimit = engine.options.maxWorkerChunkBytes ?? ENGINE_BASELINE.maxWorkerChunkBytes;

  const policySnapshot: SecurityPolicySnapshot = 'fingerprint' in (options.engine.options.policy as SecurityPolicy | SecurityPolicySnapshot)
    ? (options.engine.options.policy as SecurityPolicySnapshot)
    : freezePolicySnapshot(options.engine.options.policy as SecurityPolicy);

  let handshakeState: 'pending' | 'ok' | 'rejected' | 'idle' = 'idle';
  let handshakeResolve: ((r: Result<void>) => void) | null = null;
  let remoteCoreVersion = '';
  let idSeq = 0;
  let disposed = false;
  const pendingEvals = new Map<number, { resolve: (r: Result<ExpressionValue>) => void; limits: ExecutionLimits; timer: ReturnType<typeof setTimeout> }>();

  const schemasProvider: ScopeProvider = {
    namespaces: () => Object.keys(options.schemas),
    read: () => ({ status: 'missing' }),
    schema: (ns) => options.schemas[ns] ?? undefined,
    version: () => 0,
  };

  const failAllPending = (code: 'WORKER_UNAVAILABLE', message: string) => {
    for (const [id, pending] of [...pendingEvals.entries()]) {
      clearTimeout(pending.timer);
      pendingEvals.delete(id);
      pending.resolve({ ok: false, error: makeError(code, 'execute', message) });
    }
  };

  channel.onCrash(() => {
    // 规则 5：其上所有执行统一按 WORKER_UNAVAILABLE 失败；重启后不恢复执行状态
    if (handshakeResolve) {
      handshakeResolve({ ok: false, error: makeError('WORKER_UNAVAILABLE', 'execute', 'worker crashed during handshake') });
      handshakeResolve = null;
    }
    handshakeState = 'rejected';
    failAllPending('WORKER_UNAVAILABLE', 'worker crashed');
  });

  channel.onMessage((msg) => {
    if (disposed) return;
    if (msg.type === 'ready') {
      if (!handshakeResolve) return;
      const resolve = handshakeResolve;
      handshakeResolve = null;
      if (!msg.ok) {
        handshakeState = 'rejected';
        const code = (ALL_ERROR_CODES as readonly string[]).includes(msg.code) ? msg.code : 'WORKER_PROTOCOL_MISMATCH';
        resolve({ ok: false, error: makeError(code as ExpressionError['code'], 'artifact', msg.detail ?? 'worker rejected handshake') });
        return;
      }
      // 第二道比对（F-67）：ready 回显与本地常量比，不一致不发 eval
      if (msg.protocolVersion !== '1' || msg.runtimeVersion !== RUNTIME_VERSION
        || msg.registryFingerprint !== engine.options.registry.fingerprint) {
        handshakeState = 'rejected';
        resolve({ ok: false, error: makeError('VERSION_MISMATCH', 'artifact', 'ready echo differs from local authority') });
        return;
      }
      // 包轴标注项（F-72）：差异进 §13.3 审计与 §18.5 差分报告，不拒绝
      remoteCoreVersion = msg.coreVersion;
      if (msg.coreVersion !== CORE_VERSION) {
        audit({ kind: 'core-version-diff', localCoreVersion: CORE_VERSION, remoteCoreVersion: msg.coreVersion });
      }
      handshakeState = 'ok';
      resolve({ ok: true, value: undefined });
      return;
    }
    if (msg.type === 'result') {
      const pending = pendingEvals.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingEvals.delete(msg.id);
      if (msg.ok) {
        // 约束 8 判据一/二：value 与 stats 任一违规即整条作废（不得半接受）
        const violation = checkInboundValue(msg.value, pending.limits) ?? checkInboundStats(msg.stats, pending.limits);
        if (violation) {
          audit({ kind: 'inbound-violation', field: violation.field, reason: violation.reason, runtimeVersion: RUNTIME_VERSION, coreVersion: remoteCoreVersion });
          pending.resolve({ ok: false, error: makeError('INVALID_EXPRESSION_VALUE', 'execute', 'inbound worker payload rejected', { details: { boundary: 'worker', direction: 'inbound', field: violation.field, reason: violation.reason } }) });
          return;
        }
        // 读数不进本端账本（F-63 对偶）：stats 只作审计/对账面，此处不消费进任何 budget
        options.onRemoteStats?.(msg.stats);
        pending.resolve({ ok: true, value: msg.value });
      } else {
        // 判据三：error 分支复校；结构不合规 → WORKER_PROTOCOL_MISMATCH，内容非法 → INVALID_EXPRESSION_VALUE
        const verdict = checkInboundError(msg.error);
        if (verdict === 'structural') {
          audit({ kind: 'inbound-violation', field: 'error', reason: 'structural', runtimeVersion: RUNTIME_VERSION, coreVersion: remoteCoreVersion });
          pending.resolve({ ok: false, error: makeError('WORKER_PROTOCOL_MISMATCH', 'artifact', 'inbound error envelope structurally invalid') });
        } else if (verdict === 'content') {
          audit({ kind: 'inbound-violation', field: 'error.details', reason: 'value-model', runtimeVersion: RUNTIME_VERSION, coreVersion: remoteCoreVersion });
          pending.resolve({ ok: false, error: makeError('INVALID_EXPRESSION_VALUE', 'execute', 'inbound error details violate scalar domain', { details: { boundary: 'worker', direction: 'inbound', field: 'error.details', reason: 'value-model' } }) });
        } else {
          pending.resolve({ ok: false, error: msg.error });
        }
      }
      return;
    }
    if (msg.type === 'read') {
      // 应答 Worker 的 read RPC：宿主 Provider 读取（已授权面由宿主 grant 装配保证），复用 result 信封
      const read = options.dataScope.read(msg.namespace, msg.path);
      let reply: WorkerMessage;
      if (read.status === 'ok') {
        reply = { type: 'result', id: msg.id, ok: true, value: read.value, stats: ZERO_STATS };
      } else if (read.status === 'missing') {
        reply = { type: 'result', id: msg.id, ok: true, value: undefined, stats: ZERO_STATS };
      } else if (read.status === 'denied') {
        reply = { type: 'result', id: msg.id, ok: false, error: makeError('ACCESS_DENIED', 'security', 'host provider denied read', { details: { namespace: msg.namespace } }) };
      } else {
        reply = { type: 'result', id: msg.id, ok: false, error: makeError(read.code, 'execute', 'host provider read failed') };
      }
      // 规则 2：read 回包同受整条上限约束（无分片语义）
      const bytes = canonicalBytes(reply);
      if (bytes > msgLimit) {
        audit({ kind: 'oversize', bytes, limit: msgLimit, envelope: 'result', namespace: msg.namespace });
        reply = { type: 'result', id: msg.id, ok: false, error: makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'read reply exceeds maxWorkerMessageBytes', { details: { bytes, limit: msgLimit } }) };
      }
      channel.post(reply);
      return;
    }
    // init/eval/cancel 是发起侧信封，宿主收到即结构异常（对端角色错乱），审计不处理
    audit({ kind: 'protocol-unexpected', envelope: msg.type });
  });

  return {
    handshake(): Promise<Result<void>> {
      if (handshakeState === 'ok') return Promise.resolve({ ok: true, value: undefined });
      if (handshakeState !== 'idle') {
        return Promise.resolve({ ok: false, error: makeError('WORKER_PROTOCOL_MISMATCH', 'artifact', 'handshake already settled') });
      }
      handshakeState = 'pending';
      const init: WorkerMessage = {
        type: 'init', protocolVersion: '1',
        coreVersion: CORE_VERSION,
        languageVersion: engine.options.languageVersion,
        compilerVersion: COMPILER_VERSION,
        runtimeVersion: RUNTIME_VERSION,
        registryFingerprint: engine.options.registry.fingerprint,
        policyFingerprint: policySnapshot.fingerprint,
        contextFingerprint: contextFingerprintOf(schemasProvider),
        policy: policySnapshot,
        schemas: options.schemas,
      };
      const bytes = canonicalBytes(init);
      if (bytes > msgLimit) {
        handshakeState = 'rejected';
        return Promise.resolve({ ok: false, error: makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'init exceeds maxWorkerMessageBytes', { details: { bytes, limit: msgLimit } }) });
      }
      return new Promise<Result<void>>((resolve) => {
        handshakeResolve = resolve;
        channel.post(init);
      });
    },

    evaluate(artifact, req) {
      const id = ++idSeq;
      if (handshakeState !== 'ok') {
        return { id, result: Promise.resolve({ ok: false, error: makeError('WORKER_PROTOCOL_MISMATCH', 'artifact', 'handshake not passed; eval not sent') }) };
      }
      const limits = req.limits ?? effectiveLimits(artifact.profile, engine.options.limits, policySnapshot.maxExecutionTime, undefined);
      const deadlineAt = req.deadlineAt ?? clock() + limits.timeoutMs;
      // wire 形态：字面量走 encodeLiteral（T1-ROUND-01 同形），接收侧 loadArtifact 九项重校验
      const wire = { ...artifact, ast: serializeAst(artifact.ast) } as unknown as CompiledExpression;
      const evalMsg: WorkerMessage = { type: 'eval', id, artifact: wire, grant: req.grant, limits, chunks: req.chunks, deadlineAt, traceId: req.traceId };
      // 发起侧提前失败（规则 2：两侧不要求同值，任一侧超限即整条拒绝）
      const bytes = canonicalBytes(evalMsg);
      if (bytes > msgLimit) {
        audit({ kind: 'oversize', bytes, limit: msgLimit, envelope: 'eval' });
        return { id, result: Promise.resolve({ ok: false, error: makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'eval exceeds maxWorkerMessageBytes', { details: { bytes, limit: msgLimit } }) }) };
      }
      for (const ns of Object.keys(req.chunks)) {
        const cb = canonicalBytes(req.chunks[ns]);
        if (cb > chunkLimit) {
          audit({ kind: 'oversize', bytes: cb, limit: chunkLimit, envelope: 'eval', namespace: ns });
          return { id, result: Promise.resolve({ ok: false, error: makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'chunk exceeds maxWorkerChunkBytes', { details: { bytes: cb, limit: chunkLimit, namespace: ns } }) }) };
        }
      }
      const result = new Promise<Result<ExpressionValue>>((resolve) => {
        // 规则 3：超时主线程 terminate() 并按 TIMEOUT 处理；被 terminate 的执行不得重放
        const timer = setTimeout(() => {
          if (!pendingEvals.has(id)) return;
          pendingEvals.delete(id);
          channel.terminate();
          audit({ kind: 'deadline-terminate', executionId: id, deadlineAt });
          resolve({ ok: false, error: makeError('TIMEOUT', 'execute', 'worker deadline exceeded; instance terminated') });
          failAllPending('WORKER_UNAVAILABLE', 'instance terminated after deadline');
        }, Math.max(0, deadlineAt - clock()));
        pendingEvals.set(id, { resolve, limits, timer });
        channel.post(evalMsg);
      });
      return { id, result };
    },

    cancel(id) {
      if (!disposed) channel.post({ type: 'cancel', id });
    },

    dispose() {
      disposed = true;
      failAllPending('WORKER_UNAVAILABLE', 'host disposed');
      channel.terminate();
    },
  };
}

/** read 应答的 stats 占位（v1 信封复用 result 变体；Worker 只消费 value 面，占位不进任何账本）。 */
const ZERO_STATS = Object.freeze({
  steps: 0, functionCalls: 0, functionCost: 0, callbackInvocations: 0,
  contextReads: 0, materializedBytes: 0, maxDepthReached: 0, elapsedMs: 0, cacheHit: 'none' as const,
});