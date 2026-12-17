/**
 * API 参数与响应映射（§11.3，§19 第二阶段「API 参数与响应映射」项）。
 *
 * §11.3 只有散文义务（无冻结类型）：「支持请求参数、请求体、请求头、响应映射和错误映射表达式。
 * API 执行仍由 API 服务管理。」本模块交付五类映射的编译/执行通道，全部固定 transform 档
 * （§3.4 能力矩阵：API 参数映射、数据转换）；HTTP 请求的发起、重试、错误捕获归 API Runtime，
 * 表达式侧只算数据（§21 决策 6 同一条分界）。
 *
 * 上下文约定（§3.3）：API 返回数据经 api 命名空间进入上下文（如 api.getUser.data）；
 * 响应/错误映射的 scope 由 API Runtime 装配（把响应体/错误事实放进 api 命名空间），
 * 请求向映射的 scope 携带 form/page 等来源数据。装配义务在宿主，本层不发明数据通道。
 */
import type { CompiledExpression, CompileResult, ExpressionEngine, ExpressionValue, Result, TypeRef } from '@lowcode-expr/core';
import { makeDiagnostic, unwrapResult } from '@lowcode-expr/core';
import type { AdapterExecutionInput } from '../execution';

/**
 * §11.3 的五类映射。取值是适配器侧的分类标签（文档未冻结枚举名，ADR-0003 登记），
 * 每一类都只决定「何时求值、scope 里装什么」，不改变 transform 档的语义与预算。
 */
export type ApiMappingKind =
  /**
   * 含义：请求参数映射——把上下文数据算成 URL 查询参数。
   * 触发位置：API Runtime 发起请求前；scope 携带 form/page 等来源命名空间。
   * 作用：产出键值数据，序列化与编码归 API Runtime。
   */
  | 'params'
  /**
   * 含义：请求体映射——算出请求体结构。
   * 触发位置：API Runtime 发起请求前；与 params 同一时机、不同载荷面。
   * 作用：产出对象/数组值，Content-Type 与序列化归 API Runtime。
   */
  | 'body'
  /**
   * 含义：请求头映射——算出请求头键值。
   * 触发位置：API Runtime 发起请求前。
   * 作用：产出键值数据；头值的字符串化由 expectedType 约束（宿主声明），本层不额外强制。
   */
  | 'headers'
  /**
   * 含义：响应映射——把 API 返回数据变换成平台侧结构。
   * 触发位置：API Runtime 收到成功响应后；scope 的 api 命名空间携带响应体。
   * 作用：产出变换后的数据供页面/流程消费。
   */
  | 'response'
  /**
   * 含义：错误映射——把 API 错误事实变换成平台侧错误结构。
   * 触发位置：API Runtime 捕获失败后；scope 的 api 命名空间携带错误事实（状态码/消息等）。
   * 作用：产出结构化错误数据；是否重试/补偿仍归 API Runtime。
   */
  | 'error';

/** 一条 API 映射定义（持久化的编译输入，与 §11.1 绑定模型同构但无 profile 自由度）。 */
export interface ApiMappingDefinition {
  /** 五类之一。 */
  readonly kind: ApiMappingKind;
  /** 表达式稳定标识（落库键）。 */
  readonly expressionId: string;
  /** 映射源码。 */
  readonly source: string;
  /** 期望结果类型（可选）：声明时编译期约束 + 执行后收窄双重生效。 */
  readonly expectedType?: TypeRef;
}

const KIND_SET: readonly ApiMappingKind[] = ['params', 'body', 'headers', 'response', 'error'];

/**
 * 编译一条 API 映射：固定 transform 档。kind 越界（持久化 JSON 边界）fail-closed 拒绝，
 * 通道复用 compileBinding 的先例：ARTIFACT_INVALID（phase='artifact'，params.kind='api-mapping'）。
 */
export function compileApiMapping(engine: ExpressionEngine, def: ApiMappingDefinition): CompileResult {
  if (def === null || typeof def !== 'object' || !KIND_SET.includes(def.kind)) {
    return {
      success: false,
      artifact: null,
      diagnostics: [makeDiagnostic('ARTIFACT_INVALID', 'artifact',
        'api mapping kind must be one of params/body/headers/response/error',
        { params: { kind: 'api-mapping', field: 'kind' } })],
      cacheHit: 'none',
    };
  }
  return engine.compile(def.source, {
    profile: 'transform',
    expressionId: def.expressionId,
    expectedType: def.expectedType,
  });
}

/**
 * 执行一条 API 映射：createContext（transform 档）→ evaluateSync → 按 def.expectedType 收窄。
 * 与 evaluateBinding 同形：失败原样走 error 腿，不吞错不降级。
 */
export function evaluateApiMapping(
  engine: ExpressionEngine,
  artifact: CompiledExpression,
  def: ApiMappingDefinition,
  input: AdapterExecutionInput,
): Result<ExpressionValue> {
  const ctx = engine.createContext({
    profile: 'transform',
    grant: input.grant,
    scope: input.scope,
    expression: artifact,
    traceId: input.traceId,
    tenantId: input.tenantId,
    limitsOverride: input.limitsOverride,
    signal: input.signal,
  });
  if (!ctx.ok) return ctx;
  const outcome = engine.evaluateSync(artifact, ctx.value);
  if (!outcome.ok) return outcome;
  return def.expectedType ? unwrapResult(outcome, def.expectedType) : outcome;
}