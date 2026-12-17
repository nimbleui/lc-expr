/**
 * Worker 侧运行时（§7.6.1 启动序列 L2103–2123 + 硬性约束 1~8 的接收侧义务）。
 *
 * 装配三步：① 静态注册官方函数得 workerRegistry（fingerprint 必须与主线程编译期一致）；
 * ② 收 init 校验（拒绝判定项 = 语义三项 + 三枚指纹 + schemas + policy 本体重算；
 * 标注项 = coreVersion，只进审计不拒绝，F-72）；③ 用 init.policy 快照建引擎（F-59：
 * 策略本体是 Worker 侧 ExecutionContext.security 的唯一来源，缺字段即 WORKER_PROTOCOL_MISMATCH，
 * 不得降级继续握手——降级等价于策略层缺失但允许执行，fail-open）。
 *
 * 同步 read 与异步 RPC 的衔接（ADR-0003 登记，文档冻结意图未冻结机制）：
 * ScopeProvider.read 是同步签名而跨边界读是请求-响应，JS 无法在同步读里阻塞等 RPC。
 * 本实现用**预取轮**：每轮求值用记录型 Provider 收集未命中路径（返回 missing 占位），
 * 轮末把全部未命中经 read RPC 取回、入站复校后写入执行内缓存，再跑下一轮；
 * 直到某一轮完整求值零未命中——该轮才是真执行（stats 取它的账本）。
 * 「同一次执行内 memo 结果」（边界表）由执行内缓存满足；轮数上界 = maxContextReads+1，
 * 超限报 EXECUTION_LIMIT（动态键每轮至多揭示一批新路径，合法执行的读次数受同一预算约束）。
 *
 * read 应答复用 result 信封（v1 未单列专用变体，L2174/L2204 登记的相邻缺口）：
 * Worker 只消费其 value 面，stats 槽位是占位零值、不进任何账本（F-63 跨界读数不进账）。
 */
import type {
  CompiledExpression, ExecutionLimits, ExpressionError, ExpressionValue, ProviderRead,
  ScopeProvider, SecurityPolicySnapshot, TypeRef,
} from '@lowcode-expr/core';
import {
  COMPILER_VERSION, CORE_VERSION, RUNTIME_VERSION, ENGINE_BASELINE, EngineConfigError,
  canonicalBytes, contextFingerprintOf, createExpressionEngine, makeError, newAbortController,
  policySnapshotFingerprint, validateValue,
} from '@lowcode-expr/core';
import type { ExpressionEngine } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import type { WorkerChannel, WorkerMessage } from './protocol';
import { checkInboundValue } from './inbound';

/** Worker 装配参数：租户绑定 + 本地版本/预算权威（判定权不得交给对端，F-65）。 */
export interface ExpressionWorkerOptions {
  /** 本实例绑定的租户（§7.7：禁止跨租户复用；eval.grant.tenantId 不一致即 ACCESS_DENIED）。 */
  readonly tenantId: string;
  /** 本端 DSL 版本权威（与 init.languageVersion 比对）。 */
  readonly languageVersion: string;
  /** 本端执行预算收紧（只许收紧，超基线装配期拒绝）。 */
  readonly limits?: Partial<ExecutionLimits>;
  /** 整条信封上限（接收侧以自身装配值判定，缺省 ENGINE_BASELINE）。 */
  readonly maxWorkerMessageBytes?: number;
  /** 单片上限（同上）。 */
  readonly maxWorkerChunkBytes?: number;
  /** 墙钟来源（deadline 换算与审计时刻）。 */
  readonly clock?: () => number;
  /** §13.3 审计面（超限/coreVersion 差异/入站违规；D.5 脱敏字段）。 */
  readonly onAudit?: (entry: Readonly<Record<string, string | number | boolean>>) => void;
}

/** 一次在飞执行的登记态。 */
interface Execution {
  readonly controller: AbortController;
  readonly limits: ExecutionLimits;
  executionId: string;
  /** 在飞 read RPC 数（RemoteScopeProvider.pendingReads 的写入点）。 */
  inFlight: number;
  /** readId → RPC 应答结算。 */
  readonly pendingReads: Map<number, { resolve: (read: ProviderRead) => void; reject: (err: ExpressionError) => void }>;
  cancelled: boolean;
}

/** 数据路径键（执行内缓存用）：命名空间 + JSON 路径，区分数组下标与字符串键。 */
const pathKey = (ns: string, path: readonly (string | number)[]) => ns + ':' + JSON.stringify(path);

/** 在分片值里走路径（快照读语义：断裂/越界 → missing，不报错）。 */
function walkChunk(root: ExpressionValue, path: readonly (string | number)[]): ProviderRead {
  let cur: ExpressionValue = root;
  for (const seg of path) {
    if (cur === null || cur === undefined) return { status: 'missing' };
    if (typeof cur !== 'object') return { status: 'missing' };
    if (Array.isArray(cur)) {
      // §7.2.2 规则 6：数组白名单只读属性仅 length，必须与 snapshotProvider 的 readPath 同口径
      // （否则 `page.list.length` 在 Worker 侧折成 missing，§18.5 四端一致当场分叉）
      if (seg === 'length') { cur = cur.length; continue; }
      if (typeof seg !== 'number' || !Number.isInteger(seg) || seg < 0 || seg >= cur.length) return { status: 'missing' };
      cur = cur[seg];
    } else {
      if (typeof seg !== 'string') return { status: 'missing' };
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { status: 'missing' };
      cur = (cur as Record<string, ExpressionValue>)[seg];
    }
  }
  return { status: 'ok', value: cur };
}

/**
 * 构造 Worker 侧运行时。启动即静态注册标准函数（握手步骤 1），等待 init。
 * 返回 dispose：终止通道并取消全部在飞执行。
 */
export function createExpressionWorker(channel: WorkerChannel, options: ExpressionWorkerOptions): { dispose(): void } {
  if (typeof options.tenantId !== 'string' || options.tenantId.length === 0) {
    throw new TypeError('worker tenantId must be a non-empty string');
  }
  const clock = options.clock ?? Date.now;
  const audit = options.onAudit ?? (() => {});
  const msgLimit = options.maxWorkerMessageBytes ?? ENGINE_BASELINE.maxWorkerMessageBytes;
  const chunkLimit = options.maxWorkerChunkBytes ?? ENGINE_BASELINE.maxWorkerChunkBytes;
  if (msgLimit > ENGINE_BASELINE.maxWorkerMessageBytes) {
    throw new EngineConfigError('limits-relaxed', 'maxWorkerMessageBytes', ENGINE_BASELINE.maxWorkerMessageBytes, msgLimit);
  }
  if (chunkLimit > ENGINE_BASELINE.maxWorkerChunkBytes) {
    throw new EngineConfigError('limits-relaxed', 'maxWorkerChunkBytes', ENGINE_BASELINE.maxWorkerChunkBytes, chunkLimit);
  }
  if (chunkLimit > msgLimit) {
    throw new EngineConfigError('worker-limits-inverted', 'maxWorkerChunkBytes', msgLimit, chunkLimit);
  }

  // 握手步骤 1：Worker 自建 Registry（FunctionRegistrySnapshot 含闭包不可跨边界，边界表）
  const workerRegistry = registerStandardFunctions().buildSnapshot();

  let engine: ExpressionEngine | null = null;
  let handshake: 'pending' | 'ok' | 'rejected' = 'pending';
  let initSchemas: Record<string, TypeRef | null> = {};
  let initContextFingerprint = '';
  let remoteCoreVersion = '';
  const executions = new Map<number, Execution>();
  let readIdSeq = 0;
  let disposed = false;

  const postResultError = (id: number, error: ExpressionError) => {
    if (!disposed) channel.post({ type: 'result', id, ok: false, error });
  };

  /** schemas 副本 → 编译面 Provider（只 namespaces/schema，read 恒 missing——Worker 不编译）。 */
  const schemasProvider = (schemas: Record<string, TypeRef | null>): ScopeProvider => ({
    namespaces: () => Object.keys(schemas),
    read: () => ({ status: 'missing' }),
    schema: (ns) => schemas[ns] ?? undefined,
    version: () => 0,
  });

  function handleInit(msg: Extract<WorkerMessage, { type: 'init' }>): void {
    const reject = (code: 'WORKER_PROTOCOL_MISMATCH' | 'VERSION_MISMATCH', detail: string) => {
      handshake = 'rejected';
      channel.post({ type: 'ready', ok: false, code, detail });
    };
    // 结构面：缺 policy / runtimeVersion 等必填字段 → WORKER_PROTOCOL_MISMATCH（不得当旧语义降级，L2157）
    if (msg.protocolVersion !== '1'
      || typeof msg.languageVersion !== 'string' || msg.languageVersion.length === 0
      || typeof msg.compilerVersion !== 'string' || typeof msg.runtimeVersion !== 'string'
      || typeof msg.registryFingerprint !== 'string' || typeof msg.policyFingerprint !== 'string'
      || typeof msg.contextFingerprint !== 'string' || typeof msg.coreVersion !== 'string'
      || msg.policy === null || typeof msg.policy !== 'object'
      || msg.schemas === null || typeof msg.schemas !== 'object') {
      reject('WORKER_PROTOCOL_MISMATCH', 'init envelope structure invalid');
      return;
    }
    const p = msg.policy as SecurityPolicySnapshot;
    if (typeof p.tenantId !== 'string' || typeof p.policyVersion !== 'string'
      || !Array.isArray(p.allowedNamespaces) || !Array.isArray(p.allowedFunctions)
      || !Array.isArray(p.allowedProperties) || typeof p.fingerprint !== 'string'
      || typeof p.maxExecutionTime !== 'number') {
      reject('WORKER_PROTOCOL_MISMATCH', 'init.policy snapshot shape invalid');
      return;
    }
    // F-59：policy.fingerprint 按 D.3 末段重算比对（本端重算，不采信对端自述）
    const recomputed = policySnapshotFingerprint({
      policyVersion: p.policyVersion,
      allowedNamespaces: p.allowedNamespaces,
      allowedFunctions: p.allowedFunctions,
      allowedProperties: p.allowedProperties,
    });
    if (recomputed !== p.fingerprint || msg.policyFingerprint !== recomputed) {
      reject('VERSION_MISMATCH', 'policy fingerprint mismatch');
      return;
    }
    // 语义三项：各以本地常量为权威（F-67 两侧都比）
    if (msg.languageVersion !== options.languageVersion
      || msg.compilerVersion !== COMPILER_VERSION
      || msg.runtimeVersion !== RUNTIME_VERSION) {
      reject('VERSION_MISMATCH', 'semantic version mismatch');
      return;
    }
    if (msg.registryFingerprint !== workerRegistry.fingerprint) {
      reject('VERSION_MISMATCH', 'registry fingerprint mismatch');
      return;
    }
    // contextFingerprint：用 init.schemas 按 D.6 同一实现重算（core 导出，四端同源）
    if (contextFingerprintOf(schemasProvider(msg.schemas)) !== msg.contextFingerprint) {
      reject('VERSION_MISMATCH', 'context fingerprint mismatch');
      return;
    }
    // coreVersion 是标注项（F-72）：差异只进审计，不拒绝
    remoteCoreVersion = msg.coreVersion;
    if (msg.coreVersion !== CORE_VERSION) {
      audit({ kind: 'core-version-diff', localCoreVersion: CORE_VERSION, remoteCoreVersion: msg.coreVersion });
    }

    initSchemas = msg.schemas;
    initContextFingerprint = msg.contextFingerprint;
    engine = createExpressionEngine({
      languageVersion: options.languageVersion,
      registry: workerRegistry,
      policy: p,
      limits: options.limits,
      maxWorkerMessageBytes: msgLimit,
      maxWorkerChunkBytes: chunkLimit,
      clock,
      scope: schemasProvider(msg.schemas),
    });
    handshake = 'ok';
    // ready 回显自身 bundle 常量，不是 init 镜像（F-67）
    channel.post({
      type: 'ready', ok: true, protocolVersion: '1',
      coreVersion: CORE_VERSION, runtimeVersion: RUNTIME_VERSION,
      registryFingerprint: workerRegistry.fingerprint,
    });
  }

  /** 发一次 read RPC 并等应答；应答入站复校（约束 8 的 Worker 侧对称义务）。 */
  function rpcRead(exec: Execution, ns: string, path: readonly (string | number)[]): Promise<ProviderRead> {
    return new Promise<ProviderRead>((resolve, reject) => {
      const id = ++readIdSeq;
      exec.inFlight += 1;
      exec.pendingReads.set(id, {
        resolve: (read) => { exec.inFlight -= 1; exec.pendingReads.delete(id); resolve(read); },
        reject: (err) => { exec.inFlight -= 1; exec.pendingReads.delete(id); reject(err); },
      });
      channel.post({ type: 'read', id, executionId: exec.executionId, namespace: ns, path: [...path] });
    });
  }

  async function handleEval(msg: Extract<WorkerMessage, { type: 'eval' }>): Promise<void> {
    if (handshake !== 'ok' || !engine) {
      postResultError(msg.id, makeError('WORKER_PROTOCOL_MISMATCH', 'artifact', 'handshake not passed; eval refused'));
      return;
    }
    // 规则 2：单片上限（接收侧自身装配值判定；禁止截断后返回）
    for (const ns of Object.keys(msg.chunks)) {
      const bytes = canonicalBytes(msg.chunks[ns]);
      if (bytes > chunkLimit) {
        audit({ kind: 'oversize', bytes, limit: chunkLimit, envelope: 'eval', namespace: ns });
        postResultError(msg.id, makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'eval chunk exceeds maxWorkerChunkBytes', { details: { bytes, limit: chunkLimit, namespace: ns } }));
        return;
      }
      // 分片是入站载荷：§9.1 值模型复校（边界表「纯数据，受 §9.1 约束」）
      if (validateValue(msg.chunks[ns], msg.limits)) {
        postResultError(msg.id, makeError('INVALID_EXPRESSION_VALUE', 'execute', 'eval chunk violates value model', { details: { boundary: 'worker', direction: 'inbound', field: `chunks.${ns}`, reason: 'value-model' } }));
        return;
      }
    }
    // §7.7：租户绑定校验（避免租户 A 的引擎跑租户 B 的 grant）
    if (msg.grant.tenantId !== options.tenantId) {
      postResultError(msg.id, makeError('ACCESS_DENIED', 'security', 'grant tenant does not match worker binding', { details: { field: 'tenantId' } }));
      return;
    }
    // §4.4.2 九项加载重校验（wire 产物；artifactVersion/实现版本/指纹都在其中）
    const loaded = engine.loadArtifact(msg.artifact);
    if (!loaded.ok) { postResultError(msg.id, loaded.error); return; }
    const artifact: CompiledExpression = loaded.value;
    if (artifact.contextFingerprint !== initContextFingerprint) {
      postResultError(msg.id, makeError('VERSION_MISMATCH', 'artifact', 'artifact context fingerprint differs from init material'));
      return;
    }

    const exec: Execution = {
      controller: newAbortController(), limits: msg.limits, executionId: '',
      inFlight: 0, pendingReads: new Map(), cancelled: false,
    };
    executions.set(msg.id, exec);
    // deadline 换算（ADR-0003：假设两端墙钟粗同步；主线程另有 terminate 兜底，规则 3）
    const remaining = Math.max(0, msg.deadlineAt - clock());
    const timeoutMs = Math.min(msg.limits.timeoutMs, remaining);
    const cache = new Map<string, ProviderRead>();
    const maxRounds = msg.limits.maxContextReads + 1;

    try {
      for (let round = 0; ; round++) {
        if (exec.cancelled) {
          postResultError(msg.id, makeError('CANCELLED', 'execute', 'execution cancelled'));
          return;
        }
        if (round > maxRounds) {
          postResultError(msg.id, makeError('EXECUTION_LIMIT', 'execute', 'remote read prefetch rounds exceeded', { details: { field: 'maxContextReads' } }));
          return;
        }
        const misses: Array<{ ns: string; path: readonly (string | number)[] }> = [];
        // 记录型 RemoteScopeProvider：分片本地走路径；远端命名空间查执行内缓存，未命中记 miss 返 missing 占位
        const provider: ScopeProvider & { readonly pendingReads: number } = {
          namespaces: () => Object.keys(initSchemas),
          schema: (ns) => initSchemas[ns] ?? undefined,
          version: () => 0,
          get pendingReads() { return exec.inFlight; },
          read: (ns, path) => {
            if (Object.prototype.hasOwnProperty.call(msg.chunks, ns)) return walkChunk(msg.chunks[ns], path);
            const k = pathKey(ns, path);
            const hit = cache.get(k);
            if (hit) return hit;
            misses.push({ ns, path });
            return { status: 'missing' };
          },
        };
        const ctxRes = engine.createContext({
          profile: artifact.profile, grant: msg.grant, scope: provider, expression: artifact,
          traceId: msg.traceId, tenantId: msg.grant.tenantId,
          limitsOverride: { ...msg.limits, timeoutMs },
          signal: exec.controller.signal,
        });
        if (!ctxRes.ok) { postResultError(msg.id, ctxRes.error); return; }
        const ctx = ctxRes.value;
        exec.executionId = ctx.executionId;
        const outcome = artifact.profile === 'async-read'
          ? await engine.evaluateAsync(artifact, ctx)
          : engine.evaluateSync(artifact, ctx);
        if (exec.cancelled) {
          postResultError(msg.id, makeError('CANCELLED', 'execute', 'execution cancelled'));
          return;
        }
        if (misses.length === 0) {
          // 零未命中轮 = 真执行；stats 取本端账本（跨界读数不进账的对偶：本端账本自产）
          const stats = ctx.trace ? ctx.trace.stats : ctx.budget.snapshot();
          if (!outcome.ok) { postResultError(msg.id, outcome.error); return; }
          const reply: WorkerMessage = { type: 'result', id: msg.id, ok: true, value: outcome.value, stats };
          // 规则 2 响应向：整条上限（result 无分片语义，不得借分片上限放宽）
          const replyBytes = canonicalBytes(reply);
          if (replyBytes > msgLimit) {
            audit({ kind: 'oversize', bytes: replyBytes, limit: msgLimit, envelope: 'result' });
            postResultError(msg.id, makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'result exceeds maxWorkerMessageBytes', { details: { bytes: replyBytes, limit: msgLimit } }));
            return;
          }
          channel.post(reply);
          return;
        }
        // 预取本轮未命中（并发请求-响应；应答在 onMessage 的 result 分支入站复校后结算）
        await Promise.all(misses.map(async ({ ns, path }) => {
          const read = await rpcRead(exec, ns, path);
          cache.set(pathKey(ns, path), read);
        }));
      }
    } catch (e) {
      const err = e as ExpressionError;
      if (err && typeof err === 'object' && typeof err.code === 'string') {
        postResultError(msg.id, err);
      } else {
        postResultError(msg.id, makeError('RUNTIME_ERROR', 'execute', 'worker evaluation failed'));
      }
    } finally {
      executions.delete(msg.id);
    }
  }

  channel.onMessage((msg) => {
    if (disposed) return;
    // 规则 2 整条上限：接收侧自查（先于一切解析；超限整条拒绝，绝不部分接受）
    const bytes = canonicalBytes(msg);
    if (bytes > msgLimit) {
      audit({ kind: 'oversize', bytes, limit: msgLimit, envelope: msg.type });
      if (msg.type === 'init') {
        handshake = 'rejected';
        channel.post({ type: 'ready', ok: false, code: 'WORKER_RESULT_TOO_LARGE', detail: 'init exceeds maxWorkerMessageBytes' });
      } else if (msg.type === 'eval') {
        postResultError(msg.id, makeError('WORKER_RESULT_TOO_LARGE', 'execute', 'message exceeds maxWorkerMessageBytes', { details: { bytes, limit: msgLimit } }));
      }
      return;
    }
    switch (msg.type) {
      case 'init':
        if (handshake === 'pending') handleInit(msg);
        return;
      case 'eval':
        void handleEval(msg);
        return;
      case 'cancel': {
        const exec = executions.get(msg.id);
        if (exec) {
          exec.cancelled = true;
          exec.controller.abort();
          // 规则 4：进行中的 read RPC 立即失败回 CANCELLED
          const cancelled = makeError('CANCELLED', 'execute', 'read cancelled');
          for (const pending of [...exec.pendingReads.values()]) pending.reject(cancelled);
        }
        return;
      }
      case 'result': {
        // Worker 收到的 result 只能是 read 应答（v1 复用 result 信封，相邻缺口已登记）
        for (const exec of executions.values()) {
          const pending = exec.pendingReads.get(msg.id);
          if (!pending) continue;
          if (msg.ok) {
            // 约束 8 对称义务：read 应答值入站复校，违规按 ProviderRead error 失败，不得回退 undefined/null
            const violation = checkInboundValue(msg.value, exec.limits);
            if (violation) {
              audit({ kind: 'inbound-violation', field: violation.field, reason: violation.reason, runtimeVersion: RUNTIME_VERSION, coreVersion: remoteCoreVersion });
              pending.resolve({ status: 'error', code: 'INVALID_EXPRESSION_VALUE' });
            } else {
              pending.resolve({ status: 'ok', value: msg.value });
            }
          } else {
            pending.resolve({ status: 'error', code: msg.error.code });
          }
          return;
        }
        return;
      }
      default:
        // 未知 type / ready 镜像：结构不合规（规则 1 分码），Worker 侧静默丢弃并审计
        audit({ kind: 'protocol-unexpected', envelope: (msg as { type: string }).type });
        return;
    }
  });

  return {
    dispose() {
      disposed = true;
      for (const exec of executions.values()) {
        exec.cancelled = true;
        exec.controller.abort();
      }
      engine?.dispose();
      channel.terminate();
    },
  };
}