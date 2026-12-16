/**
 * 差分矩阵执行器与文本报告（§18.5 / 附录 G.3 T3）。
 *
 * 矩阵语义：以参考腿（缺省 `node`）为基准，把每条向量的归一化结果与其余各腿逐字段比对；
 * 同时按腿汇总 ok / compile-error / runtime-error / context-error / rejected / leg-error 计数。
 * 腿内抛出的异常统一兜底为 `leg-error` 结果（不中断整轮矩阵），保证一次运行就能看到全部发现。
 */
import { diffOutcomes } from './normalize';
import { ALL_DIFF_FIELDS } from './types';
import type {
  DifferentialFinding, DifferentialReport, LegSummary, MatrixOptions, NormalizedOutcome,
} from './types';

interface MutableSummary {
  leg: string;
  total: number;
  ok: number;
  compileError: number;
  runtimeError: number;
  contextError: number;
  rejected: number;
  legError: number;
  statsMissing: number;
  findings: number;
}

/** 运行差分矩阵：逐向量驱动全部腿，产出发现列表与按腿汇总。 */
export async function runDifferentialMatrix(options: MatrixOptions): Promise<DifferentialReport> {
  const { vectors, legs } = options;
  if (!Array.isArray(vectors) || vectors.length === 0) {
    throw new RangeError('vectors must be a non-empty array');
  }
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new RangeError('legs must be a non-empty array');
  }
  const legNames = legs.map((l) => l.name);
  if (new Set(legNames).size !== legNames.length) {
    throw new RangeError('leg names must be unique');
  }
  const referenceLeg = options.referenceLeg ?? (legNames.includes('node') ? 'node' : legNames[0]);
  if (!legNames.includes(referenceLeg)) {
    throw new RangeError(`reference leg not found: ${referenceLeg}`);
  }
  const fields = options.fields ?? ALL_DIFF_FIELDS;
  if (fields.length === 0) {
    throw new RangeError('fields must be a non-empty array');
  }

  const summaries = new Map<string, MutableSummary>();
  for (const legName of legNames) {
    summaries.set(legName, {
      leg: legName, total: 0, ok: 0, compileError: 0, runtimeError: 0,
      contextError: 0, rejected: 0, legError: 0, statsMissing: 0, findings: 0,
    });
  }
  const findings: DifferentialFinding[] = [];
  let checkedCells = 0;

  for (let i = 0; i < vectors.length; i++) {
    const vector = vectors[i];
    const outcomes = new Map<string, NormalizedOutcome>();
    for (const leg of legs) {
      let outcome: NormalizedOutcome;
      try {
        outcome = await leg.evaluate(vector);
      } catch (e) {
        outcome = { kind: 'leg-error', legError: e instanceof Error ? e.message : String(e) };
      }
      outcomes.set(leg.name, outcome);
      const s = summaries.get(leg.name)!;
      s.total += 1;
      switch (outcome.kind) {
        case 'ok': s.ok += 1; break;
        case 'compile-error': s.compileError += 1; break;
        case 'runtime-error': s.runtimeError += 1; break;
        case 'context-error': s.contextError += 1; break;
        case 'rejected': s.rejected += 1; break;
        default: s.legError += 1;
      }
      if ((outcome.kind === 'ok' || outcome.kind === 'runtime-error') && outcome.stats === undefined) {
        s.statsMissing += 1;
      }
    }
    const referenceOutcome = outcomes.get(referenceLeg)!;
    for (const leg of legs) {
      if (leg.name === referenceLeg) continue;
      const diffs = diffOutcomes(referenceOutcome, outcomes.get(leg.name)!, fields);
      for (const d of diffs) {
        findings.push({
          vectorId: vector.id,
          field: d.field,
          referenceLeg,
          leg: leg.name,
          reference: d.reference,
          actual: d.actual,
        });
        summaries.get(leg.name)!.findings += 1;
      }
      checkedCells += 1;
    }
    options.onProgress?.(i + 1, vectors.length);
  }

  return {
    vectorCount: vectors.length,
    legs: legNames,
    referenceLeg,
    fields,
    findings,
    summaries: legNames.map((n) => ({ ...summaries.get(n)! }) as LegSummary),
    checkedCells,
  };
}

/** 把差分报告格式化成可读文本（表头 + 按腿汇总 + 发现列表，默认最多列 20 条发现）。 */
export function formatReport(report: DifferentialReport, options: { maxFindings?: number } = {}): string {
  const maxFindings = options.maxFindings ?? 20;
  const lines: string[] = [];
  lines.push('四端一致性差分报告（§18.5 / T3）');
  lines.push(`vectors=${report.vectorCount} legs=${report.legs.join(',')} reference=${report.referenceLeg} fields=${report.fields.join(',')}`);
  lines.push(`checkedCells=${report.checkedCells} findings=${report.findings.length}`);
  const header = ['leg', 'total', 'ok', 'compile', 'runtime', 'context', 'rejected', 'leg-error', 'stats-missing', 'findings'];
  lines.push(header.join('\t'));
  for (const s of report.summaries) {
    lines.push([
      s.leg, s.total, s.ok, s.compileError, s.runtimeError,
      s.contextError, s.rejected, s.legError, s.statsMissing, s.findings,
    ].join('\t'));
  }
  if (report.findings.length === 0) {
    lines.push('findings: none（各腿逐字段一致）');
  } else {
    lines.push(`findings (first ${Math.min(maxFindings, report.findings.length)} of ${report.findings.length}):`);
    for (const f of report.findings.slice(0, maxFindings)) {
      lines.push(`  [${f.vectorId}] ${f.leg} vs ${f.referenceLeg} · ${f.field}: reference=${f.reference} actual=${f.actual}`);
    }
    if (report.findings.length > maxFindings) {
      lines.push(`  ... ${report.findings.length - maxFindings} more`);
    }
  }
  return lines.join('\n');
}
