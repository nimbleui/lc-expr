/**
 * 四端一致性差分矩阵的公共类型面（§18.5 / 附录 G.3 T3 / §14.1 T2-CACHE-06）。
 *
 * 口径：差分字段清单取自 §14.1「判定方法」与附录 G.4 T2-CACHE-06——
 * `value`、`error.code`、`error.phase`、`error.details`、`stats.steps` 任一项不等即语义分叉；
 * 编译面另比对诊断序列（`code / severity / phase / params`，与 testkit 的 assertDiagnostics 同口径）。
 * 身份三件套（expressionId / executionId / traceId）与 elapsedMs 刻意不进差分（§13.3 / D.5 口径）。
 */
import type { ExpressionProfile } from '@lowcode-expr/core';

/** 一条差分向量的最小输入面（与附录 G.3 golden vectors 的前四列同形）。 */
export interface DifferentialVector {
  readonly id: string;
  readonly source: string;
  /** 缺省按 `'transform'`（与 golden vectors 的缺省档一致）。 */
  readonly profile?: ExpressionProfile;
  /** 注入 `page` 命名空间的变量数据（其余命名空间为空对象）。 */
  readonly data?: Record<string, unknown>;
}

/** 归一化后的错误投影：只留差分关心的三字段（message / span / 身份三件套不进差分）。 */
export interface NormalizedError {
  readonly code: string;
  readonly phase: string;
  readonly details: Readonly<Record<string, string | number | boolean>>;
}

/** 归一化后的诊断投影：与 testkit CompileExpectation.diagnostics 的字段面同口径。 */
export interface NormalizedDiagnostic {
  readonly code: string;
  readonly severity: string;
  readonly phase: string;
  readonly params: Readonly<Record<string, string | number | boolean>>;
}

/**
 * 单腿单向量的归一化结果。
 * `kind` 是跨腿对账的分支判别式：分支不同则 value 与 error 无从对照，差分在 kind 处短路。
 * `leg-error` 表示该腿自身抛出异常（harness 兜底，属缺陷而非语义结论）。
 */
export type OutcomeKind = 'ok' | 'compile-error' | 'runtime-error' | 'context-error' | 'rejected' | 'leg-error';

export interface NormalizedOutcome {
  readonly kind: OutcomeKind;
  /** kind === 'ok' 时的求值结果（可能为 undefined，与 valueUndefined 配对）。 */
  readonly value?: unknown;
  /** 显式标出"结果为 undefined"（JSON 比对无法区分"未给"与"值为 undefined"）。 */
  readonly valueUndefined?: boolean;
  readonly error?: NormalizedError;
  readonly diagnostics?: readonly NormalizedDiagnostic[];
  readonly stats?: { readonly steps: number };
  /** kind === 'leg-error' 时的宿主异常描述。 */
  readonly legError?: string;
}

/** 差分字段枚举（顺序即报告列序）。 */
export type DiffField =
  | 'kind'
  | 'value'
  | 'error.code'
  | 'error.phase'
  | 'error.details'
  | 'diagnostics'
  | 'stats.steps';

export const ALL_DIFF_FIELDS: readonly DiffField[] = Object.freeze([
  'kind', 'value', 'error.code', 'error.phase', 'error.details', 'diagnostics', 'stats.steps',
]);

/** 一条腿：把向量求值并归一化为 NormalizedOutcome；可带一次性准备与释放。 */
export interface DifferentialLeg {
  readonly name: string;
  evaluate(vector: DifferentialVector): NormalizedOutcome | Promise<NormalizedOutcome>;
  dispose?(): void | Promise<void>;
}

/** 单条差分发现：某腿在某向量某字段上与参考腿不等。 */
export interface DifferentialFinding {
  readonly vectorId: string;
  readonly field: DiffField;
  readonly referenceLeg: string;
  readonly leg: string;
  readonly reference: string;
  readonly actual: string;
}

/** 单腿汇总（按 kind 计数 + 该腿产生的发现数）。 */
export interface LegSummary {
  readonly leg: string;
  readonly total: number;
  readonly ok: number;
  readonly compileError: number;
  readonly runtimeError: number;
  readonly contextError: number;
  readonly rejected: number;
  readonly legError: number;
  /** 该腿 kind 为 ok / runtime-error 但未提供 stats.steps 的向量数（不可观测面显式计数）。 */
  readonly statsMissing: number;
  readonly findings: number;
}

/** 差分矩阵报告。 */
export interface DifferentialReport {
  readonly vectorCount: number;
  readonly legs: readonly string[];
  readonly referenceLeg: string;
  readonly fields: readonly DiffField[];
  readonly findings: readonly DifferentialFinding[];
  readonly summaries: readonly LegSummary[];
  /** 参与比对的腿×向量格数（不含参考腿自身的自比）。 */
  readonly checkedCells: number;
}

/** 矩阵运行选项。 */
export interface MatrixOptions {
  readonly vectors: readonly DifferentialVector[];
  readonly legs: readonly DifferentialLeg[];
  /** 参考腿名；缺省取 `'node'`（若存在），否则取第一条腿。 */
  readonly referenceLeg?: string;
  /** 参与比对的字段子集；缺省全部 ALL_DIFF_FIELDS。 */
  readonly fields?: readonly DiffField[];
  /** 进度回调（done 从 1 起）。 */
  readonly onProgress?: (done: number, total: number) => void;
}
