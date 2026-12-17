/**
 * @lowcode-expr/server 公共类型面（§7.6.1 规则 7 / §19 第四阶段「服务端运行时」）。
 *
 * 服务端运行时是 Node / 流程服务端的 in-process 参考实现：每个租户装配一台独立引擎
 * （policy / registry / scope / 编译与结果缓存全部按租户隔离），对外只暴露「请求 → 结构化响应」
 * 的求值面；不复制任何求值语义（同一 Core），不引入 HTTP 框架依赖（传输由宿主接）。
 */
import type {
  CapabilityGrant,
  Diagnostic,
  EngineStats,
  ExecutionLimits,
  ExecutionStats,
  ExecutionTrace,
  ExpressionEngine,
  ExpressionError,
  ExpressionProfile,
  ExpressionValue,
  FunctionRegistrySnapshot,
  ScopeProvider,
  SecurityPolicy,
  SecurityPolicySnapshot,
  TypeRef,
} from '@lowcode-expr/core';

/** 单个租户的运行时装配（每项对应一台独立引擎；tenantId 必须全局唯一）。 */
export interface TenantRuntimeConfig {
  /** 租户标识（非空，唯一）；与 policy.tenantId、grant.tenantId 必须一致，否则请求被拒。 */
  readonly tenantId: string;
  /** DSL 语言版本（宿主声明，§14.1）。 */
  readonly languageVersion: string;
  /** 平台侧静态策略（必填；与 Core EngineOptions.policy 同形，装配期由 Core 校验）。 */
  readonly policy: SecurityPolicy | SecurityPolicySnapshot;
  /** 函数注册快照（必填；与 Core EngineOptions.registry 同形）。 */
  readonly registry: FunctionRegistrySnapshot;
  /** 服务端上下文 Provider（必填；编译期 Schema 与执行期读取共用同一份）。 */
  readonly scope: ScopeProvider;
  /** 变量 Schema 版本标签（可选；仅透传记录，不参与指纹，§14.1）。 */
  readonly schemaVersion?: string;
  /** 引擎级预算收紧声明（可选；只允许比基线更紧，违反由 Core 抛 EngineConfigError）。 */
  readonly limits?: Partial<ExecutionLimits>;
  /** 编译 + 结果缓存上限（可选；缺省由 Core 取 ENGINE_BASELINE.maxCacheEntries）。 */
  readonly maxCacheEntries?: number;
  /** 时刻来源（可选；透传 Core 引擎，测试注入假时钟）。 */
  readonly clock?: () => number;
  /** 标识符生成器（可选；透传 Core 引擎）。 */
  readonly idFactory?: () => string;
}

/**
 * 审计条目（§14.1 `expression_execution_audit` 写入契约的运行时投影）。
 * 失败 / 拒绝 / 超预算 100% 记录（sampled 恒 true）；成功执行默认不记录，按 traceId 确定性采样后记录（code='OK'）。
 */
export interface ServerAuditEntry {
  readonly tenantId: string;
  readonly expressionId: string;
  readonly executionId: string;
  readonly traceId: string;
  /** 错误码；成功采样条目固定为 `'OK'`。 */
  readonly code: string;
  readonly ok: boolean;
  /** 是否命中记录策略（失败/拒绝恒 true；成功按 successSampleRate 命中才记录）。 */
  readonly sampled: boolean;
  /** 记录时刻（audit.clock()，毫秒 epoch）。 */
  readonly at: number;
}

/** 审计配置：sink 必填；成功采样率缺省 0（D.5：成功默认不落审计，采样率 1/1000 起步、按租户可配）。 */
export interface ServerAuditOptions {
  sink: (entry: ServerAuditEntry) => void;
  /** 成功执行采样率，取值 [0, 1]，缺省 0；采样按 traceId 的 SHA-256 确定性分桶。 */
  successSampleRate?: number;
  /** 审计时刻来源，缺省 Date.now。 */
  clock?: () => number;
}

/** 运行时装配选项。 */
export interface ServerRuntimeOptions {
  /** 租户配置清单（非空，tenantId 不得重复）。 */
  tenants: readonly TenantRuntimeConfig[];
  /** 审计配置（可选；不传则不产出审计条目）。 */
  audit?: ServerAuditOptions;
  /** 性能监控聚合器（可选；不传则不记录执行观测）。 */
  metrics?: RuntimeMetrics;
  /** 观测时刻来源（可选；用于 ExecutionObservation.at，缺省 Date.now）。 */
  clock?: () => number;
  /** 缺省 traceId 生成器（可选；缺省 `srv-trace-<n>`，实例内递增）。 */
  idFactory?: () => string;
}

/**
 * 单次执行的观测记录（性能监控的采样单元；字段取自 §13.3 可观测字段映射表）。
 * 成功/失败/拒绝全量记录（与审计的「成功按 traceId 采样」不同：监控要算真实错误率与延迟分布）。
 */
export interface ExecutionObservation {
  readonly tenantId: string;
  readonly status: ServerEvalStatus;
  /** 成功为 `'OK'`，失败为对应错误码或首条 error 诊断码。 */
  readonly code: string;
  readonly ok: boolean;
  /**
   * 缓存命中面：执行路径取 `ExecutionStats.cacheHit`（`'result'`）或 `CompileResult.cacheHit`
   * （`'parse'` / `'compile'` / `'none'`）；未进入编译/执行的响应（rejected）恒 `'none'`。
   */
  readonly cacheHit: 'none' | 'parse' | 'compile' | 'result';
  /** 执行耗时（毫秒；来自 `ExecutionStats.elapsedMs`，未执行响应为 0）。 */
  readonly elapsedMs: number;
  readonly steps: number;
  readonly functionCalls: number;
  readonly functionCost: number;
  /** 观测时刻（毫秒 epoch，取 `ServerRuntimeOptions.clock`，缺省 Date.now）。 */
  readonly at: number;
}

/** 单租户窗口内的指标汇总（`createRuntimeMetrics` 产出；空样本时计数/比率/分位均为 0）。 */
export interface MetricsSummary {
  readonly tenantId: string;
  /** 窗口内样本数（≤ maxSamplesPerTenant）。 */
  readonly sampleCount: number;
  readonly ok: number;
  readonly compileError: number;
  readonly contextError: number;
  readonly runtimeError: number;
  readonly rejected: number;
  /** 非 ok 占比：`(sampleCount - ok) / sampleCount`。 */
  readonly errorRate: number;
  /** 按 code 分桶（含成功 `'OK'`），键按字典序。 */
  readonly byCode: Readonly<Record<string, number>>;
  /** 延迟分位（毫秒，最近秩法）：p50 / p95 / max / avg。 */
  readonly latency: {
    readonly p50: number;
    readonly p95: number;
    readonly max: number;
    readonly avg: number;
  };
  readonly steps: { readonly total: number; readonly avg: number };
  readonly functions: { readonly calls: number; readonly cost: number };
  readonly cacheHits: {
    readonly none: number;
    readonly parse: number;
    readonly compile: number;
    readonly result: number;
  };
  /** 非 `'none'` 命中占比：`(parse + compile + result) / sampleCount`。 */
  readonly cacheHitRate: number;
}

/** 运行时指标聚合器接口（按租户隔离、每租户有界窗口）。 */
export interface RuntimeMetrics {
  record(observation: ExecutionObservation): void;
  /** 单租户汇总；未知租户返回全零汇总。 */
  snapshot(tenantId: string): MetricsSummary;
  /** 全部已观测租户的汇总（按 tenantId 字典序分键；不产出跨租户混合数字）。 */
  snapshotAll(): Readonly<Record<string, MetricsSummary>>;
  /** 清空指定租户窗口；缺省清空全部租户。 */
  reset(tenantId?: string): void;
}

/** 指标聚合器装配选项。 */
export interface RuntimeMetricsOptions {
  /** 每租户保留的最近观测条数（环形窗口），缺省 1000；必须是正整数。 */
  readonly maxSamplesPerTenant?: number;
}

/** 一次服务端求值请求。tenantId 由可信平台上下文给出（§7.7），不从 DSL 读取。 */
export interface ServerEvalRequest {
  readonly tenantId: string;
  readonly source: string;
  readonly profile: ExpressionProfile;
  readonly grant: CapabilityGrant;
  /** 链路关联键（可选；缺省由运行时 idFactory 生成）。 */
  readonly traceId?: string;
  /** 表达式标识（可选；透传 compile，缺省由租户引擎生成）。 */
  readonly expressionId?: string;
  /** 结果约束（可选；透传 compile）。 */
  readonly expectedType?: TypeRef;
  /** 运行期收紧声明（可选；透传 createContext，只允许更紧）。 */
  readonly limitsOverride?: Partial<ExecutionLimits>;
  /** 取消信号（可选；透传 createContext）。 */
  readonly signal?: AbortSignal;
}

/**
 * 响应状态：
 * - `ok`：求值成功；
 * - `compile-error`：编译失败（diagnostics 含 error）；
 * - `context-error`：上下文构造失败（如租户/档位不一致、快照超限）；
 * - `runtime-error`：求值返回 ExpressionError（含越权、预算、函数错误等）；
 * - `rejected`：请求在进入引擎前被拒（未知租户、字段缺失、运行时已 dispose）。
 */
export type ServerEvalStatus = 'ok' | 'compile-error' | 'context-error' | 'runtime-error' | 'rejected';

/** 结构化响应（永不抛异常；所有失败都折进 status / error / diagnostics）。 */
export interface ServerEvalResponse {
  readonly ok: boolean;
  readonly status: ServerEvalStatus;
  readonly tenantId: string;
  readonly traceId: string;
  readonly expressionId?: string;
  readonly diagnostics?: readonly Diagnostic[];
  readonly value?: ExpressionValue;
  readonly error?: ExpressionError;
  readonly trace?: ExecutionTrace;
  readonly stats?: ExecutionStats;
  readonly cacheHit?: 'none' | 'parse' | 'compile';
}

/** 服务端运行时实例。 */
export interface ServerRuntime {
  /** 已注册租户清单（装配序）。 */
  readonly tenants: readonly string[];
  hasTenant(tenantId: string): boolean;
  /** 取租户引擎（监控/预编译用；未知租户或已 dispose 返回 undefined）。 */
  engineOf(tenantId: string): ExpressionEngine | undefined;
  /** 取租户引擎累计统计（未知租户或已 dispose 返回 undefined）。 */
  statsOf(tenantId: string): EngineStats | undefined;
  /** 同步求值（async-read 档调用异步函数会得到运行期错误；需要异步请用 evaluateAsync）。 */
  evaluate(request: ServerEvalRequest): ServerEvalResponse;
  /** 异步求值：async-read 档走 engine.evaluateAsync，其余档走 evaluateSync；Promise 永不 reject。 */
  evaluateAsync(request: ServerEvalRequest): Promise<ServerEvalResponse>;
  /** 释放全部租户引擎（幂等）；之后请求返回 rejected / ENGINE_DISPOSED。 */
  dispose(): void;
}
