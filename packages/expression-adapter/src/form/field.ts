/**
 * 表单引擎字段表达式（§11.4，§19 第二阶段平台集成的表单面）。
 *
 * §11.4 义务：支持动态必填、动态显示、动态校验、动态计算和动态选项；字段表达式不得直接写入
 * 其他字段——计算结果由表单状态管理器按字段规则提交（表达式侧只读由 §9.1 冻结值构造保证，
 * 本层不提供任何写通道）。字段依赖图与增量计算队列经 dependency/（§8.2/§8.3 平台侧）接入，
 * 完整增量调度属第三阶段（ADR-0001 §3）。
 *
 * 校验硬口径（§11.4 L2594）：validator 的 expectedType 必须显式写成
 * union([boolean, object{ valid, message?, params? }]) 两条腿，禁止用 any 兜底；
 * 返回值落在两腿之外（0、''、任意对象）一律 TYPE_MISMATCH，不做 truthy 兜底。
 * 本模块把该 union 冻结成 validatorExpectedType() 唯一构造点，validate 类规则强制使用它，
 * 调用方不得自带 expectedType 覆盖（覆盖等于把 §11.4 的判据交给端侧策略）。
 */
import type { CompiledExpression, CompileResult, ExpressionEngine, ExpressionProfile, ExpressionValue, Result, TypeRef } from '@lowcode-expr/core';
import { makeDiagnostic, unwrapResult } from '@lowcode-expr/core';
import type { AdapterExecutionInput } from '../execution';

/**
 * §11.4 的五类动态字段规则。kind → Profile 的映射是本适配器的冻结口径（ADR-0003 登记）：
 * 文档只冻结了 validator 的结果约束与 condition 的布尔约束，其余三档按 §3.4 能力矩阵就近选取。
 */
export type FormFieldKind =
  /**
   * 含义：动态必填——按上下文算出字段是否必填。
   * 触发位置：表单状态变化时由表单引擎重算；Profile=condition，结果必须 Boolean 本身。
   * 作用：驱动必填标记与提交前检查，truthy 非布尔会被 Core 拒绝（A.1 末条）。
   */
  | 'required'
  /**
   * 含义：动态显示——按上下文算出字段是否可见。
   * 触发位置：同 required；Profile=condition。
   * 作用：驱动显隐；与组件属性绑定（§11.1）的区别是数据源为表单字段而非组件状态。
   */
  | 'visible'
  /**
   * 含义：动态校验——算出字段值是否合法。
   * 触发位置：字段值变化/提交时；Profile=validator，expectedType 强制取 validatorExpectedType()。
   * 作用：返回 Boolean 或 ValidationResult（valid=false 时 message 必填，该条散文规则由宿主表单引擎解释）。
   */
  | 'validate'
  /**
   * 含义：动态计算——由其他字段算出本字段值。
   * 触发位置：依赖字段变化时；Profile=pure-sync（同步纯计算）。
   * 作用：结果由表单状态管理器提交到本字段，表达式不直接写字段（§11.4）。
   */
  | 'compute'
  /**
   * 含义：动态选项——算出选择类字段的候选集。
   * 触发位置：依赖数据变化时；Profile=transform（数据变换，允许只读上下文与纯函数）。
   * 作用：产出数组/对象值供选项渲染。
   */
  | 'options';

/** kind → Profile 冻结映射（唯一出处，compileFieldRule 与文档对账共用）。 */
export const FIELD_KIND_PROFILE: Readonly<Record<FormFieldKind, ExpressionProfile>> = Object.freeze({
  required: 'condition',
  visible: 'condition',
  validate: 'validator',
  compute: 'pure-sync',
  options: 'transform',
});

/**
 * §11.4 冻结的 validator expectedType：union([boolean, object{valid, message?, params?}])。
 * 每次调用返回新对象（TypeRef 是数据，调用方可冻结/序列化）；两条腿的形状逐字对应 L2594。
 *
 * params 腿的诚实记录：ValidationResult.params 的键值域是 Record<string, string|number|boolean>，
 * TypeRef 的 object 腿表达不了「任意键 + 标量值域」，故声明为空键表 object（知道是对象、键未声明，
 * isAssignable 对空键表恒真）——值域约束由 §9.1 值模型在运行期兜住，类型层不假装能判键值域。
 */
export function validatorExpectedType(): TypeRef {
  return {
    kind: 'union',
    members: [
      { kind: 'primitive', name: 'boolean' },
      {
        kind: 'object',
        properties: {
          valid: { type: { kind: 'primitive', name: 'boolean' } },
          message: { type: { kind: 'primitive', name: 'string' }, optional: true },
          params: { type: { kind: 'object', properties: {} }, optional: true },
        },
      },
    ],
  };
}

/** 一条字段规则定义（持久化的编译输入）。 */
export interface FormFieldRule {
  /** 五类之一。 */
  readonly kind: FormFieldKind;
  /** 表达式稳定标识（落库键）。 */
  readonly expressionId: string;
  /** 规则源码。 */
  readonly source: string;
  /**
   * 期望结果类型（可选，validate 类除外——validate 强制取 validatorExpectedType()，本字段被忽略）。
   * required/visible 的布尔约束由 condition 档强制，声明与否不改变该约束。
   */
  readonly expectedType?: TypeRef;
}

const KIND_SET: readonly FormFieldKind[] = ['required', 'visible', 'validate', 'compute', 'options'];

/**
 * 编译一条字段规则：按 FIELD_KIND_PROFILE 取档；validate 类强制注入 validatorExpectedType()。
 * kind 越界（持久化 JSON 边界）fail-closed：ARTIFACT_INVALID（params.kind='form-field'），
 * 与 compileBinding/compileApiMapping 同一通道先例（ADR-0003）。
 */
export function compileFieldRule(engine: ExpressionEngine, rule: FormFieldRule): CompileResult {
  if (rule === null || typeof rule !== 'object' || !KIND_SET.includes(rule.kind)) {
    return {
      success: false,
      artifact: null,
      diagnostics: [makeDiagnostic('ARTIFACT_INVALID', 'artifact',
        'form field kind must be one of required/visible/validate/compute/options',
        { params: { kind: 'form-field', field: 'kind' } })],
      cacheHit: 'none',
    };
  }
  const expectedType = rule.kind === 'validate' ? validatorExpectedType() : rule.expectedType;
  return engine.compile(rule.source, {
    profile: FIELD_KIND_PROFILE[rule.kind],
    expressionId: rule.expressionId,
    expectedType,
  });
}

/**
 * 执行一条字段规则：createContext → evaluateSync → 按生效 expectedType 收窄。
 * validate 类的收窄依据是冻结 union（不是调用方自述），其余类按 rule.expectedType（缺省不收窄）。
 * 结果提交归表单状态管理器：本函数只返回值，不触碰任何字段写入面（§11.4）。
 */
export function evaluateFieldRule(
  engine: ExpressionEngine,
  artifact: CompiledExpression,
  rule: FormFieldRule,
  input: AdapterExecutionInput,
): Result<ExpressionValue> {
  const ctx = engine.createContext({
    profile: FIELD_KIND_PROFILE[rule.kind],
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
  const expectedType = rule.kind === 'validate' ? validatorExpectedType() : rule.expectedType;
  return expectedType ? unwrapResult(outcome, expectedType) : outcome;
}