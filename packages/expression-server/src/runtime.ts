/**
 * 服务端运行时（§7.6.1 规则 7：Node / 流程服务端走同一 Core 的 in-process 引擎）。
 *
 * 职责边界：
 *  - 每租户一台独立引擎（policy / registry / scope / 编译与结果缓存全部按租户隔离，§7.7）；
 *  - 请求级 fail-closed 校验（未知租户、字段缺失、运行时已释放都在进入引擎前被拒）；
 *  - 与 Core 完全同一条链路：compile → createContext → evaluateSync / evaluateAsync，不复制语义；
 *  - 审计写入遵循 §14.1 / 附录 D.5：失败、拒绝、超预算 100% 记录；成功执行按 traceId 确定性采样
 *    （缺省采样率 0，即成功默认不落审计）；审计 sink 抛错不影响求值结果。
 *  - 不绑定 HTTP 框架：传输层由宿主把请求体映射为 ServerEvalRequest 并调用 evaluate/evaluateAsync；
 *    tenantId 必须来自可信平台上下文（§7.7），本层不解析任何 DSL 声明的租户。
 */
import { ALL_PROFILES, createExpressionEngine, makeError, sha256Hex } from '@lowcode-expr/core';
import type {
  CapabilityGrant,
  CompiledExpression,
  Diagnostic,
  ExecutionContext,
  ExecutionLimits,
  ExpressionEngine,
  ExpressionErrorCode,
  ExpressionProfile,
  ExpressionValue,
  PipelinePhase,
  Result,
  ScopeProvider,
  TypeRef,
} from '@lowcode-expr/core';
import type {
  ServerAuditEntry, ServerAuditOptions, ServerEvalRequest, ServerEvalResponse, ServerEvalStatus,
  ServerRuntime, ServerRuntimeOptions, TenantRuntimeConfig, ExecutionObservation, RuntimeMetrics,
} from './types';

interface TenantEntry {
  readonly engine: ExpressionEngine;
  readonly scope: ScopeProvider;
}

interface Prepared {
  readonly entry: TenantEntry;
  readonly tenantId: string;
  readonly traceId: string;
  readonly expressionId?: string;
  readonly source: string;
  readonly profile: ExpressionProfile;
  readonly grant: CapabilityGrant;
  readonly expectedType?: TypeRef;
  readonly limitsOverride?: Partial<ExecutionLimits>;
  readonly signal?: AbortSignal;
}

type PrecheckResult = { ok: true; prepared: Prepared } | { ok: false; response: ServerEvalResponse };

type PreparedContext =
  | {
      ok: true;
      engine: ExpressionEngine;
      ctx: ExecutionContext;
      artifact: CompiledExpression;
      expressionId: string;
      diagnostics: readonly Diagnostic[];
      cacheHit: 'none' | 'parse' | 'compile';
    }
  | { ok: false; response: ServerEvalResponse };

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object';
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isScopeProvider(v: unknown): v is ScopeProvider {
  return isObject(v)
    && typeof v.namespaces === 'function' && typeof v.read === 'function'
    && typeof v.schema === 'function' && typeof v.version === 'function';
}

function validateTenantConfig(config: unknown): TenantRuntimeConfig {
  if (!isObject(config)) throw new TypeError('tenant config must be an object');
  if (!isNonEmptyString(config.tenantId)) throw new TypeError('tenantId must be a non-empty string');
  if (!isNonEmptyString(config.languageVersion)) throw new TypeError('languageVersion must be a non-empty string');
  if (!isObject(config.policy)) throw new TypeError('policy is required');
  if (config.policy.tenantId !== config.tenantId) {
    throw new TypeError(`tenant config tenantId (${config.tenantId}) must equal policy.tenantId`);
  }
  if (!isScopeProvider(config.scope)) throw new TypeError('scope provider is required');
  if (config.registry === null || typeof config.registry !== 'object') throw new TypeError('registry snapshot is required');
  return config as unknown as TenantRuntimeConfig;
}

/** 成功执行采样：按 traceId 的 SHA-256 前 8 hex 位映射到 [0,1)，确定性可复现（D.5「按 traceId 采样」）。 */
function sampledByTraceId(traceId: string, rate: number): boolean {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const bucket = parseInt(sha256Hex(traceId).slice(0, 8), 16) / 0xffffffff;
  return bucket < rate;
}

/**
 * 构造服务端运行时。装配期 fail-closed：
 * - options / tenants 形状非法、tenantId 重复、tenantId 与 policy.tenantId 不一致、scope 缺方法 → TypeError / RangeError；
 * - policy / registry / limits 的合法性由 Core createExpressionEngine 校验（EngineConfigError 原样上抛）；
 * - audit.sink 非函数 → TypeError；successSampleRate 不在 [0,1] → RangeError。
 */
export function createServerRuntime(options: ServerRuntimeOptions): ServerRuntime {
  if (!isObject(options)) throw new TypeError('ServerRuntimeOptions required');
  if (!Array.isArray(options.tenants) || options.tenants.length === 0) {
    throw new RangeError('tenants must be a non-empty array');
  }

  let auditSink: ((entry: ServerAuditEntry) => void) | null = null;
  let successSampleRate = 0;
  let auditClock: () => number = Date.now;
  if (options.audit !== undefined) {
    const audit: ServerAuditOptions = options.audit;
    if (!isObject(audit) || typeof audit.sink !== 'function') throw new TypeError('audit.sink must be a function');
    successSampleRate = audit.successSampleRate ?? 0;
    if (typeof successSampleRate !== 'number' || !Number.isFinite(successSampleRate)
      || successSampleRate < 0 || successSampleRate > 1) {
      throw new RangeError('audit.successSampleRate must be a number in [0, 1]');
    }
    if (audit.clock !== undefined && typeof audit.clock !== 'function') throw new TypeError('audit.clock must be a function');
    auditClock = audit.clock ?? Date.now;
    auditSink = audit.sink;
  }

  let traceSeq = 0;
  if (options.idFactory !== undefined && typeof options.idFactory !== 'function') {
    throw new TypeError('idFactory must be a function');
  }
  const nextTraceId: () => string = options.idFactory ?? (() => `srv-trace-${++traceSeq}`);

  // 性能监控聚合器（可选）：形状 fail-closed；观测时刻来源可选（缺省 Date.now）
  let metrics: RuntimeMetrics | null = null;
  if (options.metrics !== undefined) {
    const m: unknown = options.metrics;
    if (!isObject(m) || typeof m.record !== 'function' || typeof m.snapshot !== 'function'
      || typeof m.snapshotAll !== 'function' || typeof m.reset !== 'function') {
      throw new TypeError('metrics must implement record/snapshot/snapshotAll/reset');
    }
    metrics = options.metrics;
  }
  let obsClock: () => number = Date.now;
  if (options.clock !== undefined) {
    if (typeof options.clock !== 'function') throw new TypeError('clock must be a function');
    obsClock = options.clock;
  }

  const entries = new Map<string, TenantEntry>();
  for (const raw of options.tenants) {
    const config = validateTenantConfig(raw);
    if (entries.has(config.tenantId)) throw new RangeError(`duplicate tenantId: ${config.tenantId}`);
    const engine = createExpressionEngine({
      languageVersion: config.languageVersion,
      registry: config.registry,
      policy: config.policy,
      scope: config.scope,
      ...(config.limits !== undefined ? { limits: config.limits } : {}),
      ...(config.maxCacheEntries !== undefined ? { maxCacheEntries: config.maxCacheEntries } : {}),
      ...(config.clock !== undefined ? { clock: config.clock } : {}),
      ...(config.idFactory !== undefined ? { idFactory: config.idFactory } : {}),
    });
    entries.set(config.tenantId, { engine, scope: config.scope });
  }

  let disposed = false;

  const emitAudit = (
    tenantId: string, expressionId: string, executionId: string, traceId: string,
    code: string, ok: boolean, sampled: boolean,
  ): void => {
    if (auditSink === null) return;
    const entry: ServerAuditEntry = {
      tenantId, expressionId, executionId, traceId, code, ok, sampled, at: auditClock(),
    };
    try {
      auditSink(entry);
    } catch {
      // 审计面故障不得把一次求值变成异常（ADR-0006 D4）；宿主负责 sink 可靠性
    }
  };

  /** 监控面写入：聚合器异常不得影响求值结果（与审计 sink 同口径）。 */
  const recordObservation = (observation: ExecutionObservation): void => {
    if (metrics === null || metrics === undefined) return;
    try {
      metrics.record(observation);
    } catch {
      // 监控面故障不得把一次求值变成异常（与审计 sink 同口径）
    }
  };

  /** 构造一条观测记录并写入监控面；未执行响应（rejected / compile-error / context-error）stats 取零值。 */
  const observe = (
    tenantId: string, status: ServerEvalStatus, code: string, ok: boolean,
    cacheHit: ExecutionObservation['cacheHit'],
    stats?: { elapsedMs: number; steps: number; functionCalls: number; functionCost: number },
  ): void => {
    recordObservation({
      tenantId,
      status,
      code,
      ok,
      cacheHit,
      elapsedMs: stats ? stats.elapsedMs : 0,
      steps: stats ? stats.steps : 0,
      functionCalls: stats ? stats.functionCalls : 0,
      functionCost: stats ? stats.functionCost : 0,
      at: obsClock(),
    });
  };

  const reject = (
    tenantId: string, traceId: string, expressionId: string | undefined,
    code: ExpressionErrorCode, phase: PipelinePhase, message: string,
    details?: Readonly<Record<string, string | number | boolean>>,
  ): ServerEvalResponse => {
    const error = makeError(code, phase, message, details !== undefined ? { details } : undefined);
    emitAudit(tenantId, expressionId ?? '', '', traceId, code, false, true);
    observe(tenantId, 'rejected', code, false, 'none');
    return {
      ok: false, status: 'rejected', tenantId, traceId,
      ...(expressionId !== undefined ? { expressionId } : {}),
      error,
    };
  };

  const safeTraceId = (request: unknown): string => {
    if (isObject(request) && isNonEmptyString(request.traceId)) return request.traceId;
    return nextTraceId();
  };
  const safeTenantId = (request: unknown): string =>
    (isObject(request) && typeof request.tenantId === 'string' ? request.tenantId : '');
  const safeExpressionId = (request: unknown): string | undefined =>
    (isObject(request) && isNonEmptyString(request.expressionId) ? request.expressionId : undefined);

  const precheck = (request: ServerEvalRequest): PrecheckResult => {
    if (disposed) {
      return {
        ok: false,
        response: reject(safeTenantId(request), safeTraceId(request), safeExpressionId(request),
          'ENGINE_DISPOSED', 'artifact', 'server runtime disposed'),
      };
    }
    if (!isObject(request)) {
      return {
        ok: false,
        response: reject('', nextTraceId(), undefined, 'CONTEXT_INVALID', 'execute',
          'eval request must be an object', { field: 'request' }),
      };
    }
    const tenantId = typeof request.tenantId === 'string' ? request.tenantId : '';
    const traceId = isNonEmptyString(request.traceId) ? request.traceId : nextTraceId();
    const expressionId = isNonEmptyString(request.expressionId) ? request.expressionId : undefined;
    const bad = (
      field: string,
    ): PrecheckResult => ({
      ok: false,
      response: reject(tenantId, traceId, expressionId, 'CONTEXT_INVALID', 'execute',
        `eval request field invalid: ${field}`, { field }),
    });
    if (tenantId.length === 0) return bad('tenantId');
    if (request.traceId !== undefined && !isNonEmptyString(request.traceId)) return bad('traceId');
    if (request.expressionId !== undefined && !isNonEmptyString(request.expressionId)) return bad('expressionId');
    if (typeof request.source !== 'string') return bad('source');
    if (typeof request.profile !== 'string' || !ALL_PROFILES.includes(request.profile as ExpressionProfile)) return bad('profile');
    if (!isObject(request.grant)) return bad('grant');
    if (request.expectedType !== undefined && !isObject(request.expectedType)) return bad('expectedType');
    if (request.limitsOverride !== undefined && !isObject(request.limitsOverride)) return bad('limitsOverride');

    const entry = entries.get(tenantId);
    if (!entry) {
      return {
        ok: false,
        response: reject(tenantId, traceId, expressionId, 'ACCESS_DENIED', 'security',
          'tenant runtime not registered', { reason: 'tenant-not-registered', tenantId }),
      };
    }
    return {
      ok: true,
      prepared: {
        entry, tenantId, traceId,
        ...(expressionId !== undefined ? { expressionId } : {}),
        source: request.source,
        profile: request.profile as ExpressionProfile,
        grant: request.grant as CapabilityGrant,
        ...(request.expectedType !== undefined ? { expectedType: request.expectedType } : {}),
        ...(request.limitsOverride !== undefined ? { limitsOverride: request.limitsOverride } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      },
    };
  };

  const firstErrorCode = (diagnostics: readonly Diagnostic[]): string =>
    diagnostics.find((d) => d.severity === 'error')?.code ?? 'RUNTIME_ERROR';

  /** compile + createContext 公共前半段；失败时已写审计并返回响应。 */
  const compileAndCreateContext = (prepared: Prepared): PreparedContext => {
    const engine = prepared.entry.engine;
    const compiled = engine.compile(prepared.source, {
      profile: prepared.profile,
      ...(prepared.expectedType !== undefined ? { expectedType: prepared.expectedType } : {}),
      ...(prepared.expressionId !== undefined ? { expressionId: prepared.expressionId } : {}),
    });
    const diagnostics = compiled.diagnostics;
    if (!compiled.success || compiled.artifact === null) {
      const code = firstErrorCode(diagnostics);
      emitAudit(prepared.tenantId, prepared.expressionId ?? '', '', prepared.traceId, code, false, true);
      observe(prepared.tenantId, 'compile-error', code, false, compiled.cacheHit);
      return {
        ok: false,
        response: {
          ok: false, status: 'compile-error',
          tenantId: prepared.tenantId, traceId: prepared.traceId,
          ...(prepared.expressionId !== undefined ? { expressionId: prepared.expressionId } : {}),
          diagnostics, cacheHit: compiled.cacheHit,
        },
      };
    }
    const artifact = compiled.artifact;
    const expressionId = artifact.expressionId;
    const ctxResult = engine.createContext({
      profile: prepared.profile,
      grant: prepared.grant,
      scope: prepared.entry.scope,
      expression: artifact,
      traceId: prepared.traceId,
      tenantId: prepared.tenantId,
      ...(prepared.limitsOverride !== undefined ? { limitsOverride: prepared.limitsOverride } : {}),
      ...(prepared.signal !== undefined ? { signal: prepared.signal } : {}),
    });
    if (!ctxResult.ok) {
      emitAudit(prepared.tenantId, expressionId, '', prepared.traceId, ctxResult.error.code, false, true);
      observe(prepared.tenantId, 'context-error', ctxResult.error.code, false, compiled.cacheHit);
      return {
        ok: false,
        response: {
          ok: false, status: 'context-error',
          tenantId: prepared.tenantId, traceId: prepared.traceId, expressionId,
          diagnostics, error: ctxResult.error, cacheHit: compiled.cacheHit,
        },
      };
    }
    return {
      ok: true, engine, ctx: ctxResult.value, artifact, expressionId, diagnostics, cacheHit: compiled.cacheHit,
    };
  };

  const finish = (
    prepared: Prepared,
    expressionId: string,
    executionId: string,
    diagnostics: readonly Diagnostic[],
    cacheHit: 'none' | 'parse' | 'compile',
    result: Result<ExpressionValue>,
    trace: ServerEvalResponse['trace'],
    stats: NonNullable<ServerEvalResponse['stats']>,
  ): ServerEvalResponse => {
    const base = {
      tenantId: prepared.tenantId, traceId: prepared.traceId, expressionId, diagnostics, cacheHit,
      ...(trace !== undefined ? { trace } : {}), stats,
    };
    // 缓存命中面：执行侧 result 命中优先，其次编译侧 parse/compile/none（两枚枚举不混用）
    const observedCacheHit: ExecutionObservation['cacheHit'] = stats.cacheHit !== 'none' ? stats.cacheHit : cacheHit;
    if (result.ok) {
      if (sampledByTraceId(prepared.traceId, successSampleRate)) {
        emitAudit(prepared.tenantId, expressionId, executionId, prepared.traceId, 'OK', true, true);
      }
      observe(prepared.tenantId, 'ok', 'OK', true, observedCacheHit, stats);
      return { ok: true, status: 'ok', ...base, value: result.value as ServerEvalResponse['value'] };
    }
    emitAudit(prepared.tenantId, expressionId, executionId, prepared.traceId, result.error.code, false, true);
    observe(prepared.tenantId, 'runtime-error', result.error.code, false, observedCacheHit, stats);
    return { ok: false, status: 'runtime-error', ...base, error: result.error };
  };

  const internalError = (request: unknown): ServerEvalResponse => {
    const tenantId = safeTenantId(request);
    const traceId = safeTraceId(request);
    const expressionId = safeExpressionId(request);
    emitAudit(tenantId, expressionId ?? '', '', traceId, 'RUNTIME_ERROR', false, true);
    observe(tenantId, 'rejected', 'RUNTIME_ERROR', false, 'none');
    return {
      ok: false, status: 'rejected', tenantId, traceId,
      ...(expressionId !== undefined ? { expressionId } : {}),
      error: makeError('RUNTIME_ERROR', 'execute', 'server runtime internal error', { details: { reason: 'internal-error' } }),
    };
  };

  const runSync = (prepared: Prepared): ServerEvalResponse => {
    const pre = compileAndCreateContext(prepared);
    if (!pre.ok) return pre.response;
    const result = pre.engine.evaluateSync(pre.artifact, pre.ctx);
    const trace = pre.ctx.trace;
    const stats = trace ? trace.stats : pre.ctx.budget.snapshot();
    return finish(prepared, pre.expressionId, pre.ctx.executionId, pre.diagnostics, pre.cacheHit, result, trace, stats);
  };

  const runAsync = async (prepared: Prepared): Promise<ServerEvalResponse> => {
    const pre = compileAndCreateContext(prepared);
    if (!pre.ok) return pre.response;
    const result = prepared.profile === 'async-read'
      ? await pre.engine.evaluateAsync(pre.artifact, pre.ctx)
      : pre.engine.evaluateSync(pre.artifact, pre.ctx);
    const trace = pre.ctx.trace;
    const stats = trace ? trace.stats : pre.ctx.budget.snapshot();
    return finish(prepared, pre.expressionId, pre.ctx.executionId, pre.diagnostics, pre.cacheHit, result, trace, stats);
  };

  return {
    get tenants() {
      return Object.freeze([...entries.keys()]);
    },
    hasTenant(tenantId: string): boolean {
      return entries.has(tenantId);
    },
    engineOf(tenantId: string): ExpressionEngine | undefined {
      if (disposed) return undefined;
      return entries.get(tenantId)?.engine;
    },
    statsOf(tenantId: string) {
      if (disposed) return undefined;
      return entries.get(tenantId)?.engine.stats();
    },
    evaluate(request: ServerEvalRequest): ServerEvalResponse {
      try {
        const pre = precheck(request);
        if (!pre.ok) return pre.response;
        return runSync(pre.prepared);
      } catch {
        return internalError(request);
      }
    },
    async evaluateAsync(request: ServerEvalRequest): Promise<ServerEvalResponse> {
      try {
        const pre = precheck(request);
        if (!pre.ok) return pre.response;
        return await runAsync(pre.prepared);
      } catch {
        return internalError(request);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of entries.values()) entry.engine.dispose();
    },
  };
}
