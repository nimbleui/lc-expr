/**
 * 四端一致性差分矩阵全量验证（§18.5 / 附录 G.3 T3）：
 * 207 条 golden vectors 同时经 browser（vm 沙箱）/ node（Core in-process）/ worker（握手 + eval 信封）/
 * server（@lowcode-expr/server 运行时）四条腿求值，以 node 为参考腿逐字段比对
 * value / error.code / error.phase / error.details / diagnostics / stats.steps。
 * 另含：参考腿对冻结 oracle 的逐条对账 + 故意篡改一腿的负对照（证明矩阵不是空转）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  Diagnostic, ExpressionError, ExpressionProfile, ExpressionValue, Result,
} from '@lowcode-expr/core';
import { assertDiagnostics, assertRuntime, semanticsVectors } from '@lowcode-expr/testkit';
import {
  createBrowserLeg, createCoreLeg, createServerLeg, createWorkerLeg, formatReport,
  runDifferentialMatrix,
} from '@lowcode-expr/consistency';
import type {
  DifferentialLeg, DifferentialVector, NormalizedOutcome,
} from '@lowcode-expr/consistency';

interface Vector {
  id: string;
  source: string;
  profile?: ExpressionProfile;
  data?: Record<string, unknown>;
  expect: {
    ok?: boolean; value?: unknown; valueUndefined?: boolean;
    errorCode?: string; errorPhase?: string; errorDetails?: Record<string, string | number | boolean>;
    compileError?: string; params?: Record<string, string | number | boolean>;
    warning?: string; noWarning?: string;
  };
}

const vectors = semanticsVectors.vectors as unknown as Vector[];

function toDifferential(v: Vector): DifferentialVector {
  return {
    id: v.id,
    source: v.source,
    ...(v.profile !== undefined ? { profile: v.profile } : {}),
    ...(v.data !== undefined ? { data: v.data } : {}),
  };
}

/** 用 testkit 的同一套断言工具核对单条归一化结果是否满足冻结 oracle。 */
function verifyOracle(outcome: NormalizedOutcome, v: Vector): string[] {
  const problems: string[] = [];
  const diagnostics = (outcome.diagnostics ?? []) as unknown as readonly Diagnostic[];
  if (v.expect.compileError !== undefined) {
    if (outcome.kind !== 'compile-error') {
      return [`expected compile-error, got ${outcome.kind}${outcome.error ? ` ${outcome.error.code}` : ''}`];
    }
    problems.push(...assertDiagnostics(
      diagnostics.filter((d) => d.severity === 'error'),
      [{ code: v.expect.compileError, params: v.expect.params }],
    ));
    return problems;
  }
  if (v.expect.warning !== undefined
    && !diagnostics.some((d) => d.code === v.expect.warning && d.severity === 'warning')) {
    problems.push(`missing warning ${v.expect.warning}`);
  }
  if (v.expect.noWarning !== undefined
    && diagnostics.some((d) => d.code === v.expect.noWarning && d.severity === 'warning')) {
    problems.push(`unexpected warning ${v.expect.noWarning}`);
  }
  if (outcome.kind !== 'ok' && outcome.kind !== 'runtime-error') {
    problems.push(`unexpected outcome kind ${outcome.kind}`);
    return problems;
  }
  const result: Result<ExpressionValue> = outcome.kind === 'ok'
    ? { ok: true, value: outcome.value as ExpressionValue }
    : {
        ok: false,
        error: {
          code: outcome.error!.code, phase: outcome.error!.phase, details: outcome.error!.details,
        } as unknown as ExpressionError,
      };
  problems.push(...assertRuntime(result, {
    ok: v.expect.ok ?? true,
    value: v.expect.valueUndefined ? undefined : v.expect.value,
    errorCode: v.expect.errorCode,
    errorPhase: v.expect.errorPhase,
    errorDetails: v.expect.errorDetails,
  }));
  if (v.expect.valueUndefined && !(outcome.kind === 'ok' && outcome.value === undefined)) {
    problems.push('expected ok with undefined value');
  }
  return problems;
}

test('参考腿（Node）逐条对账 golden vectors 冻结 oracle（编译诊断 / warning / value / error 三字段）', () => {
  const node = createCoreLeg();
  const problems: string[] = [];
  try {
    for (const v of vectors) {
      const outcome = node.evaluate(toDifferential(v));
      const probs = verifyOracle(outcome, v);
      if (probs.length > 0) problems.push(`${v.id}: ${probs.join('; ')}`);
    }
  } finally {
    node.dispose?.();
  }
  assert.equal(vectors.length, 207);
  assert.deepEqual(problems, [], problems.slice(0, 12).join('\n'));
});

test('四端一致性差分矩阵 × 207 条 golden vectors：browser/node/worker/server 逐字段一致', async () => {
  const browser = createBrowserLeg();
  const node = createCoreLeg();
  const worker = createWorkerLeg();
  const server = createServerLeg();
  const legs: DifferentialLeg[] = [browser, node, worker, server];
  try {
    await worker.prepare();
    const report = await runDifferentialMatrix({
      vectors: vectors.map(toDifferential),
      legs,
      referenceLeg: 'node',
    });
    assert.equal(report.vectorCount, 207);
    assert.equal(report.checkedCells, 207 * 3);
    assert.deepEqual(report.findings, [], formatReport(report, { maxFindings: 30 }));
    const expectedCompile = vectors.filter((v) => v.expect.compileError !== undefined).length;
    assert.equal(expectedCompile, 51);
    for (const s of report.summaries) {
      assert.equal(s.total, 207, s.leg);
      assert.equal(s.legError, 0, s.leg);
      assert.equal(s.contextError, 0, s.leg);
      assert.equal(s.rejected, 0, s.leg);
      assert.equal(s.findings, 0, s.leg);
      assert.equal(s.compileError, expectedCompile, s.leg);
      assert.equal(s.ok + s.runtimeError, 207 - expectedCompile, s.leg);
      // stats.steps 可观测面：browser/node/server 全量可观测；Worker 的 v1 错误回包无 stats 槽位，
      // 仅 runtime-error 分支不可观测（31 条），由 statsMissing 显式计数而非静默跳过
      assert.equal(s.statsMissing, s.leg === 'worker' ? s.runtimeError : 0, s.leg);
    }
  } finally {
    for (const leg of legs) await leg.dispose?.();
  }
});

test('负对照：故意篡改一腿的 value 与 error.code，矩阵必须定位到具体向量与字段', async () => {
  const node = createCoreLeg();
  const okVector = vectors.find((v) => v.expect.ok === true && v.expect.value !== undefined && v.expect.compileError === undefined)!;
  const errVector = vectors.find((v) => v.expect.errorCode !== undefined && v.expect.compileError === undefined)!;
  const sample = [toDifferential(okVector), toDifferential(errVector)];
  const tampered: DifferentialLeg = {
    name: 'tampered',
    evaluate(v) {
      const base = node.evaluate(v);
      if (v.id === okVector.id && base.kind === 'ok') {
        return { ...base, value: { tampered: true } };
      }
      if (v.id === errVector.id && base.kind === 'runtime-error' && base.error) {
        return { ...base, error: { ...base.error, code: 'TAMPERED_CODE' } };
      }
      return base;
    },
  };
  try {
    const report = await runDifferentialMatrix({ vectors: sample, legs: [node, tampered], referenceLeg: 'node' });
    assert.deepEqual(
      report.findings.map((f) => `${f.vectorId}:${f.field}:${f.leg}`),
      [`${okVector.id}:value:tampered`, `${errVector.id}:error.code:tampered`],
    );
    assert.ok(formatReport(report).includes('findings=2'));
  } finally {
    node.dispose?.();
  }
});
