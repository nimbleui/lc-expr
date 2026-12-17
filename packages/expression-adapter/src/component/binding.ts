/**
 * 组件属性绑定（§11.1，§19 第二阶段「组件属性绑定」项）。
 *
 * 冻结模型 ComponentExpressionBinding 是「持久化的编译输入」，与 §4.5.1 的产物绑定八项
 * 不是同一组清单（两组只在 languageVersion 一维重叠）：compilerVersion/runtimeVersion 不进本模型
 * （Core 自证的实现版本，不是租户可配置输入），policyFingerprint/contextFingerprint 也不写入
 * （编译期由策略与上下文算出写进产物）。语义变更时受影响绑定经 §8.3 失效流程重编译。
 *
 * 本模块只做两件事：把绑定编译成产物（compileBinding）、把产物在一次执行里算出收窄后的值
 * （evaluateBinding）。失败按 code 分支的 UI 策略（预算类降级/授权类提示/类型类标红，§16.3）
 * 归宿主设计器，本层不发明分类器——错误码本身就是分类依据。
 */
import type {
  CompiledExpression, CompileResult, CapabilityGrant, ExpressionEngine, ExpressionValue,
  ExecutionLimits, Result, ScopeProvider, ScopeSnapshot, TypeRef,
} from '@lowcode-expr/core';
import { makeDiagnostic, unwrapResult } from '@lowcode-expr/core';

/**
 * §11.1 冻结的组件属性绑定模型（L2532–2540 逐字字段）。
 * profile 收窄为 'pure-sync' | 'template'：组件属性只允许同步纯表达式完成属性计算，
 * 组件事件、副作用、API 请求不得在属性表达式中执行（§11.1 末条）。
 */
export interface ComponentExpressionBinding {
  /** 表达式 ID：§14.1 ExpressionDefinition.id 的稳定来源，编译时透传给 CompileOptions.expressionId。 */
  expressionId: string;
  /** 源码：事实来源（§14.1），产物只是可重建缓存。 */
  source: string;
  /** 语言版本：与引擎装配期 languageVersion 不一致即拒绝编译（绑定属于另一套 DSL 语义，须走 §14.2 迁移）。 */
  languageVersion: string;
  /** 执行 Profile：类型层已收窄两档；运行期仍复校（绑定来自持久化 JSON，类型在边界外不存在）。 */
  profile: 'pure-sync' | 'template';
  /** 期望类型：编译期约束 + 执行后 unwrapResult 收窄，双重生效（§9.2）。 */
  expectedType: TypeRef;
  /** 变量 Schema 版本（§14.1 同名同义）：只用于排障与审计，生效判定靠 contextFingerprint（D.6）。 */
  schemaVersion: string;
  /** 绑定创建时的函数 Registry 指纹：供宿主判断绑定是否过期；重编译总以引擎当前快照为准。 */
  registryFingerprint: string;
}

/**
 * 把绑定编译成产物。通道选择（ADR-0003 登记，文档冻结了绑定字段与 profile 限制但未冻结拒绝通道）：
 * - 绑定形状非法（持久化 JSON 边界，fail-closed）→ CompileResult.success=false + 单条
 *   ARTIFACT_INVALID（phase='artifact'，params.kind='binding' + field），不新增错误码；
 * - profile 越出两档 → PROFILE_NOT_ALLOWED（phase='security'，Profile 层约束，§3.4/§11.1）；
 * - languageVersion 与引擎不一致 → VERSION_MISMATCH（phase='artifact'，拒绝静默按新语义编译旧绑定）。
 * 三条都走编译期 Diagnostic 通道（§13.2 规则 5：编译期结论不进 Result 的 error 腿）。
 *
 * @param engine 装配期引擎；其 options.languageVersion 与 registry 是比对基准
 * @param binding 持久化绑定；运行期逐字段复校，不信任类型断言
 * @returns CompileResult；成功时 artifact.expressionId === binding.expressionId（落库稳定键）
 */
export function compileBinding(engine: ExpressionEngine, binding: ComponentExpressionBinding): CompileResult {
  const reject = (code: Parameters<typeof makeDiagnostic>[0], phase: Parameters<typeof makeDiagnostic>[1], message: string, field: string): CompileResult => ({
    success: false,
    artifact: null,
    diagnostics: [makeDiagnostic(code, phase, message, { params: { kind: 'binding', field } })],
    cacheHit: 'none',
  });

  if (binding === null || typeof binding !== 'object') {
    return reject('ARTIFACT_INVALID', 'artifact', 'binding must be an object', 'binding');
  }
  for (const field of ['expressionId', 'source', 'languageVersion', 'schemaVersion', 'registryFingerprint'] as const) {
    const v = binding[field];
    if (typeof v !== 'string' || v.length === 0) {
      return reject('ARTIFACT_INVALID', 'artifact', `binding.${field} must be a non-empty string`, field);
    }
  }
  if (binding.expectedType === null || typeof binding.expectedType !== 'object') {
    return reject('ARTIFACT_INVALID', 'artifact', 'binding.expectedType must be a TypeRef', 'expectedType');
  }
  if (binding.profile !== 'pure-sync' && binding.profile !== 'template') {
    return reject('PROFILE_NOT_ALLOWED', 'security', 'component binding only allows pure-sync or template', 'profile');
  }
  if (binding.languageVersion !== engine.options.languageVersion) {
    return reject('VERSION_MISMATCH', 'artifact', 'binding languageVersion does not match engine', 'languageVersion');
  }

  return engine.compile(binding.source, {
    profile: binding.profile,
    expectedType: binding.expectedType,
    expressionId: binding.expressionId,
    schemaVersion: binding.schemaVersion,
  });
}

/** evaluateBinding 的执行期输入：createContext 必填项的透传面（§16.3）。 */
export interface BindingExecutionInput {
  /** 主体级授权快照；tenantId 必须与引擎策略一致（createContext 复校）。 */
  readonly grant: CapabilityGrant;
  /** 上下文：Provider 或快照（快照超 maxSnapshotBytes 由 createContext 拒绝）。 */
  readonly scope: ScopeProvider | ScopeSnapshot;
  /** 租户 ID：由可信平台上下文提供，DSL 不能自行指定（§7.5.1）。 */
  readonly tenantId: string;
  /** 本次执行追踪 ID。 */
  readonly traceId: string;
  /** 运行期收紧来源：比上游更宽时按最小值生效（§7.5.1）。 */
  readonly limitsOverride?: Partial<ExecutionLimits>;
  /** 取消信号（§5.2 AbortSignal 贯穿）。 */
  readonly signal?: AbortSignal;
}

/**
 * 执行一次组件属性绑定：createContext → evaluateSync → unwrapResult（§16.3 的 Adapter 侧收口）。
 * 组件属性只允许同步档（compileBinding 已拦），故这里只走 evaluateSync，不接 evaluateAsync。
 * 任何一步失败都原样返回 Result 的 error 腿——不吞错、不降级、不做 truthy 兜底。
 *
 * @param engine 与编译同一装配的引擎实例
 * @param artifact compileBinding 的成功产物
 * @param binding 与 artifact 对应的绑定（提供 profile 与 expectedType 两个收窄依据）
 * @param input 执行期授权与上下文
 * @returns 成功腿的 value 已过 §9.1 校验与 expectedType 收窄，可直接 setComponentProp（§16.3）
 */
export function evaluateBinding(
  engine: ExpressionEngine,
  artifact: CompiledExpression,
  binding: ComponentExpressionBinding,
  input: BindingExecutionInput,
): Result<ExpressionValue> {
  const ctx = engine.createContext({
    profile: binding.profile,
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
  return unwrapResult(outcome, binding.expectedType);
}