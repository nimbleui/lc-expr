/**
 * 归一化与逐字段差分（§18.5 的"同一输入同一结果与同一错误码"可执行化）。
 *
 * 判等口径：
 *  - `value` 用**规范化 JSON 文本**（对象键按字典序排序、数组保序、undefined 单列）比对。
 *    与 testkit assertRuntime 的 JSON.stringify 文本比对只差"对象键序"一项——键序不属于 §9.1 值模型语义，
 *    四腿间因对象构造来源不同（快照规范化 vs 分片原值）可能出现键序差异，排序后比对避免假阳性；
 *    真正的序列化形态分叉（number/string/缺失键）仍会判不等。
 *  - `error.details` / 诊断 `params` 同法排序后比对（键序不参与语义）。
 *  - 诊断按产出序逐下标比对（顺序属可观测语义，testkit 同口径）。
 *  - kind 不等即短路：分支不同则 value 与 error 无从对照，继续逐字段比只会产出噪音。
 */
import type {
  Diagnostic, ExpressionError,
} from '@lowcode-expr/core';
import {
  ALL_DIFF_FIELDS,
} from './types';
import type {
  DiffField, NormalizedDiagnostic, NormalizedError, NormalizedOutcome,
} from './types';

/** 结构化诊断投影入参（兼容宿主/沙箱两 realm 的 Diagnostic）。 */
export interface DiagnosticLike {
  readonly code: string;
  readonly severity: string;
  readonly phase: string;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

/** 结构化错误投影入参（兼容两 realm 的 ExpressionError）。 */
export interface ErrorLike {
  readonly code: string;
  readonly phase: string;
  readonly details?: Readonly<Record<string, string | number | boolean>>;
}

/** 把 ExpressionError 投影成差分关心三字段（message / span / 身份三件套不进差分）。 */
export function projectError(error: ErrorLike): NormalizedError {
  return {
    code: String(error.code),
    phase: String(error.phase),
    details: { ...(error.details ?? {}) },
  };
}

/** 把 Diagnostic 投影成与 testkit CompileExpectation.diagnostics 同口径的四字段。 */
export function projectDiagnostic(diagnostic: DiagnosticLike): NormalizedDiagnostic {
  return {
    code: String(diagnostic.code),
    severity: String(diagnostic.severity),
    phase: String(diagnostic.phase),
    params: { ...(diagnostic.params ?? {}) },
  };
}

/** 诊断序列投影；undefined 视为空序列。 */
export function projectDiagnostics(
  diagnostics: readonly (Diagnostic | DiagnosticLike)[] | undefined,
): NormalizedDiagnostic[] {
  return (diagnostics ?? []).map((d) => projectDiagnostic(d as DiagnosticLike));
}

/** 规范化 JSON 文本：对象键排序、数组保序、undefined 显式化、其余沿用 JSON.stringify 口径。 */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'function' || t === 'symbol') return 'undefined';
  if (t !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => {
      const v = obj[k];
      return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
    })
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',') + '}';
}

/** ok 分支的值文本：undefined 显式化，其余走规范化 JSON。 */
export function valueText(outcome: NormalizedOutcome): string {
  if (outcome.valueUndefined === true || outcome.value === undefined) return 'undefined';
  return stableStringify(outcome.value);
}

/** 单条结果的一行摘要（发现报告里的 reference / actual 列）。 */
export function outcomeText(outcome: NormalizedOutcome): string {
  switch (outcome.kind) {
    case 'ok':
      return `ok:${valueText(outcome)}`;
    case 'compile-error': {
      const codes = (outcome.diagnostics ?? []).map((d) => `${d.code}@${d.phase}`).join('|');
      return `compile-error:${codes}`;
    }
    case 'runtime-error':
    case 'context-error':
    case 'rejected': {
      const e = outcome.error;
      return `${outcome.kind}:${e ? `${e.code}@${e.phase}` : 'no-error'}`;
    }
    default:
      return `leg-error:${outcome.legError ?? 'unknown'}`;
  }
}

/** 单字段差分条目。 */
export interface OutcomeDiff {
  readonly field: DiffField;
  readonly reference: string;
  readonly actual: string;
}

/**
 * 逐字段差分：以 reference 为基准比对 actual。
 * 按 fields 子集过滤；kind 不等时短路只回一条 kind 发现。
 */
export function diffOutcomes(
  reference: NormalizedOutcome,
  actual: NormalizedOutcome,
  fields: readonly DiffField[] = ALL_DIFF_FIELDS,
): OutcomeDiff[] {
  const diffs: OutcomeDiff[] = [];
  const want = new Set<DiffField>(fields);
  if (reference.kind !== actual.kind) {
    diffs.push({ field: 'kind', reference: outcomeText(reference), actual: outcomeText(actual) });
    return diffs;
  }
  const kind = reference.kind;
  // 两腿都抛异常：异常文案/栈不属语义，仅保留 kind 一致
  if (kind === 'leg-error') return diffs;

  if (kind === 'ok' && want.has('value')) {
    const rv = valueText(reference);
    const av = valueText(actual);
    if (rv !== av) diffs.push({ field: 'value', reference: rv, actual: av });
  }

  if (kind === 'runtime-error' || kind === 'context-error' || kind === 'rejected') {
    const re = reference.error;
    const ae = actual.error;
    if (want.has('error.code') && (re?.code ?? '') !== (ae?.code ?? '')) {
      diffs.push({ field: 'error.code', reference: String(re?.code), actual: String(ae?.code) });
    }
    if (want.has('error.phase') && (re?.phase ?? '') !== (ae?.phase ?? '')) {
      diffs.push({ field: 'error.phase', reference: String(re?.phase), actual: String(ae?.phase) });
    }
    if (want.has('error.details')) {
      const rs = stableStringify(re?.details ?? {});
      const as = stableStringify(ae?.details ?? {});
      if (rs !== as) diffs.push({ field: 'error.details', reference: rs, actual: as });
    }
  }

  if (want.has('diagnostics')) {
    const rd = reference.diagnostics ?? [];
    const ad = actual.diagnostics ?? [];
    if (rd.length !== ad.length) {
      diffs.push({ field: 'diagnostics', reference: `count=${rd.length}`, actual: `count=${ad.length}` });
    } else {
      for (let i = 0; i < rd.length; i++) {
        const rs = stableStringify(rd[i]);
        const as = stableStringify(ad[i]);
        if (rs !== as) {
          diffs.push({ field: 'diagnostics', reference: `[${i}] ${rs}`, actual: `[${i}] ${as}` });
        }
      }
    }
  }

  if (want.has('stats.steps') && (kind === 'ok' || kind === 'runtime-error')) {
    // 单侧不可观测（如 Worker v1 错误回包无 stats 槽位）时不判分叉，由矩阵的 statsMissing 计数显式暴露
    if (reference.stats !== undefined && actual.stats !== undefined) {
      const rs = String(reference.stats.steps);
      const as = String(actual.stats.steps);
      if (rs !== as) diffs.push({ field: 'stats.steps', reference: rs, actual: as });
    }
  }
  return diffs;
}

/** 把 ExpressionError 类型收窄用的类型守卫（供宿主代码复用；不参与差分）。 */
export function isExpressionError(value: unknown): value is ExpressionError {
  return value !== null && typeof value === 'object'
    && typeof (value as { code?: unknown }).code === 'string'
    && typeof (value as { phase?: unknown }).phase === 'string';
}
