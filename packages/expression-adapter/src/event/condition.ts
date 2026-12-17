/**
 * 事件链条件判断（§11.2，§19 第二阶段「事件链条件判断」项）。
 *
 * 交付边界：本模块只做**条件表达式**的编译与执行，以及流程级外层预算的计数器；
 * 事件链的动作编排（调用 API、执行副作用）归事件引擎本体，不在表达式基础设施内（§21 决策 6：
 * 表达式负责计算，事件链负责动作编排）。业务动作的注册面见 functions/（§11.5 三类分域）。
 *
 * 两条硬口径：
 * - condition Profile 的结果必须是 Boolean 类型本身（A.1 末条）：truthy 非布尔报 TYPE_MISMATCH，
 *   不做 ToTruth 兜底——该约束由 Core 解释器 finish 统一强制（interpreter.ts），本层不重复判定；
 * - 流程级外层预算（§11.2 L2563–2566）：表达式执行次数、循环次数、单节点耗时三维，
 *   **表达式自身预算（§5.2）不能替代流程级预算**；外层预算耗尽按流程引擎的终止/补偿策略处理，
 *   **不落入表达式运行时**——因此 FlowBudget 不产出 ExpressionError（那是 Core 管线内的载体），
 *   只给出布尔判定与读数，处置权在流程引擎（ADR-0003 登记）。
 */
import type { CompiledExpression, CompileResult, ExpressionEngine, ExpressionValue, Result } from '@lowcode-expr/core';
import type { AdapterExecutionInput } from '../execution';

/**
 * 编译一条事件链条件表达式：固定 condition 档（§3.4：流程分支、事件条件）。
 * 循环条件表达式应在循环外编译一次、每轮复用产物——第一阶段无编译缓存（ADR-0001 §3），
 * 每轮重编译会把配置期开销搬进运行期。
 *
 * @param engine 装配期引擎
 * @param source 条件源码，如 'form.amount >= 1000'（§11.2 示例）
 * @param expressionId 稳定标识（落库/提交闸门取代键需要，§10.2）；缺省由引擎生成
 * @returns CompileResult；condition 档的布尔结果约束在编译期可静态判定时即出 TYPE_MISMATCH
 */
export function compileCondition(engine: ExpressionEngine, source: string, expressionId?: string): CompileResult {
  return engine.compile(source, { profile: 'condition', expressionId });
}

/**
 * 执行一次条件判断：createContext → evaluateSync。结果必为 boolean（Core finish 强制），
 * 失败原样走 Result 的 error 腿——流程引擎按 code 分支（预算类降级/授权类提示），不吞错。
 * 本函数**不消费** FlowBudget：计数时机（节点开始/结束、是否计入失败执行）由流程引擎决定，
 * 表达式侧不越权替流程记账（§11.2 外层预算归属）。
 */
export function evaluateCondition(
  engine: ExpressionEngine,
  artifact: CompiledExpression,
  input: AdapterExecutionInput,
): Result<ExpressionValue> {
  const ctx = engine.createContext({
    profile: 'condition',
    grant: input.grant,
    scope: input.scope,
    expression: artifact,
    traceId: input.traceId,
    tenantId: input.tenantId,
    limitsOverride: input.limitsOverride,
    signal: input.signal,
  });
  if (!ctx.ok) return ctx;
  return engine.evaluateSync(artifact, ctx.value);
}

/** createFlowBudget 的三维上限（§11.2 L2563–2566 逐条对应）。 */
export interface FlowBudgetOptions {
  /** 本流程允许的表达式执行总次数。单次表达式不超限不等于总量可控——这是外层预算存在的第一理由。 */
  readonly maxExpressionExecutions: number;
  /** 本流程允许的循环总次数。循环终止条件表达式由流程引擎控制循环次数，不由表达式自身控制。 */
  readonly maxLoopIterations: number;
  /** 单节点耗时上限（毫秒）。与表达式 timeoutMs 是两把尺：节点耗时含表达式之外的动作编排时间。 */
  readonly maxNodeElapsedMs: number;
  /** 墙钟来源，缺省 Date.now；测试注入假时钟。 */
  readonly clock?: () => number;
}

/** 外层预算的只读读数（流程引擎审计/终止决策用）。 */
export interface FlowBudgetSnapshot {
  /** 已消耗的表达式执行次数。 */
  readonly expressionExecutions: number;
  /** 已消耗的循环次数。 */
  readonly loopIterations: number;
  /**
   * 耗尽维度：'none' 未耗尽；'expressions' 执行次数耗尽；'iterations' 循环次数耗尽。
   * 单节点耗时不在此列——它是逐节点判定（nodeElapsedOk），不是累计量。
   */
  readonly exhausted: 'none' | 'expressions' | 'iterations';
}

/**
 * 流程级外层预算计数器。三个方法都是**判定而非抛错**：耗尽时返回 false，
 * 由流程引擎按终止/补偿策略处置（§11.2 末条「不落入表达式运行时」）。
 * 刻意不产出 ExpressionError / 不消费 BudgetConsumer：外层预算在附录 D 基线之外独立存在（D.1 附注）。
 */
export interface FlowBudget {
  /** 记一次表达式执行；额度耗尽返回 false（本次执行不应再发起）。 */
  tryConsumeExpression(): boolean;
  /** 记一次循环迭代；额度耗尽返回 false（循环应终止）。 */
  tryConsumeLoopIteration(): boolean;
  /** 判单节点耗时是否仍在限内：startedAt 是节点开始时的 clock() 读数。 */
  nodeElapsedOk(startedAt: number): boolean;
  /** 当前读数（不可变快照）。 */
  snapshot(): FlowBudgetSnapshot;
}

/**
 * 构造流程级外层预算。入参边界 fail-closed：三维上限必须是正整数
 * （0 或负数意味着「流程不允许任何执行」，属配置错误而不是合法收紧——表达式侧的 limits 才允许收紧到 0）。
 * 配置错误抛宿主 RangeError：这是平台装配边界，不在 Core 管线内，不适用 ExpressionError 通道（§13.2）。
 */
export function createFlowBudget(options: FlowBudgetOptions): FlowBudget {
  for (const field of ['maxExpressionExecutions', 'maxLoopIterations', 'maxNodeElapsedMs'] as const) {
    const v = options[field];
    if (!Number.isInteger(v) || v <= 0) {
      throw new RangeError(`FlowBudgetOptions.${field} must be a positive integer`);
    }
  }
  const clock = options.clock ?? Date.now;
  let expressionExecutions = 0;
  let loopIterations = 0;
  return {
    tryConsumeExpression(): boolean {
      if (expressionExecutions >= options.maxExpressionExecutions) return false;
      expressionExecutions += 1;
      return true;
    },
    tryConsumeLoopIteration(): boolean {
      if (loopIterations >= options.maxLoopIterations) return false;
      loopIterations += 1;
      return true;
    },
    nodeElapsedOk(startedAt: number): boolean {
      return clock() - startedAt <= options.maxNodeElapsedMs;
    },
    snapshot(): FlowBudgetSnapshot {
      return Object.freeze({
        expressionExecutions,
        loopIterations,
        exhausted: expressionExecutions >= options.maxExpressionExecutions ? 'expressions'
          : loopIterations >= options.maxLoopIterations ? 'iterations' : 'none',
      });
    },
  };
}