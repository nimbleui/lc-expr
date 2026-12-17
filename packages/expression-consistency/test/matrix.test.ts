/**
 * 差分矩阵核心逻辑单测（正负对照）：归一化、逐字段差分、kind 短路、诊断/stats 比对、
 * 假腿矩阵归因、leg-error 兜底、装配校验与报告格式化。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_DIFF_FIELDS, diffOutcomes, formatReport, outcomeText, projectDiagnostic, projectError,
  runDifferentialMatrix, stableStringify, valueText,
} from '@lowcode-expr/consistency';
import type {
  DifferentialLeg, DifferentialVector, NormalizedOutcome,
} from '@lowcode-expr/consistency';

function ok(value: unknown, steps = 1): NormalizedOutcome {
  return { kind: 'ok', value, valueUndefined: value === undefined, stats: { steps } };
}

function runtimeErr(
  code: string, phase = 'execute', details: Record<string, string | number | boolean> = {}, steps = 2,
): NormalizedOutcome {
  return { kind: 'runtime-error', error: { code, phase, details }, stats: { steps } };
}

function compileErr(code: string, phase = 'lex'): NormalizedOutcome {
  return { kind: 'compile-error', diagnostics: [{ code, severity: 'error', phase, params: {} }] };
}

test('stableStringify：对象键排序、数组保序、undefined 显式化（键序不构成语义分叉）', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
  assert.equal(stableStringify([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  assert.equal(stableStringify(undefined), 'undefined');
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableStringify(-0), stableStringify(0));
  assert.equal(valueText(ok(undefined)), 'undefined');
  assert.equal(valueText(ok({ a: 1 })), '{"a":1}');
});

test('projectError / projectDiagnostic：只保留差分字段（message/span/身份三件套不进差分）', () => {
  assert.deepEqual(
    projectError({ code: 'DIVISION_BY_ZERO', phase: 'execute', details: { limit: 1 } }),
    { code: 'DIVISION_BY_ZERO', phase: 'execute', details: { limit: 1 } },
  );
  assert.deepEqual(
    projectError({ code: 'X', phase: 'execute' }),
    { code: 'X', phase: 'execute', details: {} },
  );
  assert.deepEqual(
    projectDiagnostic({ code: 'LEX_UNEXPECTED_CHARACTER', severity: 'error', phase: 'lex', params: { char: '@' } }),
    { code: 'LEX_UNEXPECTED_CHARACTER', severity: 'error', phase: 'lex', params: { char: '@' } },
  );
  assert.deepEqual(
    projectDiagnostic({ code: 'X', severity: 'warning', phase: 'type' }),
    { code: 'X', severity: 'warning', phase: 'type', params: {} },
  );
});

test('diffOutcomes 正对照：四字段全同 → 无发现；键序差异不算分叉', () => {
  assert.deepEqual(diffOutcomes(ok({ a: 1, b: [1, 2] }, 3), ok({ b: [1, 2], a: 1 }, 3)), []);
  assert.deepEqual(diffOutcomes(runtimeErr('X', 'execute', { a: 1, b: 2 }), runtimeErr('X', 'execute', { b: 2, a: 1 })), []);
  assert.deepEqual(diffOutcomes(compileErr('LEX_X'), compileErr('LEX_X')), []);
});

test('diffOutcomes 值分叉：值不等与 undefined 对照各自可达', () => {
  const d1 = diffOutcomes(ok({ a: 1 }), ok({ a: '1' }));
  assert.deepEqual(d1, [{ field: 'value', reference: '{"a":1}', actual: '{"a":"1"}' }]);
  const d2 = diffOutcomes(ok(undefined), ok(0));
  assert.deepEqual(d2, [{ field: 'value', reference: 'undefined', actual: '0' }]);
});

test('diffOutcomes 错误面三字段各自独立可达', () => {
  assert.deepEqual(diffOutcomes(runtimeErr('A'), runtimeErr('B')).map((d) => d.field), ['error.code']);
  assert.deepEqual(diffOutcomes(runtimeErr('A', 'execute'), runtimeErr('A', 'security')).map((d) => d.field), ['error.phase']);
  assert.deepEqual(diffOutcomes(runtimeErr('A', 'execute', { x: 1 }), runtimeErr('A', 'execute', { x: 2 })).map((d) => d.field), ['error.details']);
  const all = diffOutcomes(runtimeErr('A', 'execute', { x: 1 }), runtimeErr('B', 'security', { x: 2 }));
  assert.deepEqual(all.map((d) => d.field), ['error.code', 'error.phase', 'error.details']);
  assert.equal(all[2].reference, '{"x":1}');
  assert.equal(all[2].actual, '{"x":2}');
});

test('diffOutcomes 诊断序列：逐条比对、条数分叉、ok 分支的 warning 也参与比对', () => {
  const withWarn: NormalizedOutcome = {
    kind: 'ok', value: 1, valueUndefined: false, stats: { steps: 1 },
    diagnostics: [{ code: 'W1', severity: 'warning', phase: 'type', params: {} }],
  };
  const noWarn: NormalizedOutcome = { kind: 'ok', value: 1, valueUndefined: false, stats: { steps: 1 }, diagnostics: [] };
  const d1 = diffOutcomes(withWarn, noWarn);
  assert.deepEqual(d1, [{ field: 'diagnostics', reference: 'count=1', actual: 'count=0' }]);
  const d2 = diffOutcomes(compileErr('LEX_X'), compileErr('PARSE_Y'));
  assert.equal(d2.length, 1);
  assert.equal(d2[0].field, 'diagnostics');
  assert.ok(d2[0].reference.startsWith('[0] '));
  assert.ok(d2[0].reference.includes('LEX_X'));
  assert.ok(d2[0].actual.includes('PARSE_Y'));
  const paramDiff = diffOutcomes(
    { kind: 'compile-error', diagnostics: [{ code: 'LEX_X', severity: 'error', phase: 'lex', params: { char: '@' } }] },
    { kind: 'compile-error', diagnostics: [{ code: 'LEX_X', severity: 'error', phase: 'lex', params: { char: '#' } }] },
  );
  assert.equal(paramDiff.length, 1);
  assert.equal(paramDiff[0].field, 'diagnostics');
});

test('diffOutcomes stats.steps、kind 短路与 fields 子集过滤', () => {
  assert.deepEqual(diffOutcomes(ok(1, 3), ok(1, 4)), [{ field: 'stats.steps', reference: '3', actual: '4' }]);
  // kind 不等即短路：即使错误字段全不同也只回一条 kind 发现
  const short = diffOutcomes(ok(1), runtimeErr('X'));
  assert.deepEqual(short.map((d) => d.field), ['kind']);
  assert.ok(short[0].reference.startsWith('ok:'));
  assert.ok(short[0].actual.startsWith('runtime-error:X@execute'));
  // fields 子集：只比 value 时不报 stats.steps
  assert.deepEqual(diffOutcomes(ok(1, 3), ok(1, 4), ['value']), []);
  assert.deepEqual(diffOutcomes(ok(1, 3), ok(2, 4), ['value']).map((d) => d.field), ['value']);
  // 单侧 stats 不可观测（如 Worker 错误回包无 stats 槽位）不判分叉，由矩阵 statsMissing 显式计数
  assert.deepEqual(diffOutcomes(ok(1, 1), { kind: 'ok', value: 1 }), []);
  assert.deepEqual(diffOutcomes({ kind: 'ok', value: 1 }, ok(1, 1)), []);
  assert.equal(outcomeText({ kind: 'leg-error', legError: 'boom' }), 'leg-error:boom');
  assert.equal(ALL_DIFF_FIELDS.length, 7);
});

test('runDifferentialMatrix 假腿：发现归因到具体腿与字段、汇总计数与进度回调', async () => {
  const vectors: DifferentialVector[] = [
    { id: 'v1', source: '1+1' },
    { id: 'v2', source: 'bad' },
    { id: 'v3', source: 'x' },
  ];
  const node: DifferentialLeg = { name: 'node', evaluate: (v) => (v.id === 'v1' ? ok(2, 1) : v.id === 'v2' ? compileErr('LEX_X') : runtimeErr('E1')) };
  const browser: DifferentialLeg = { name: 'browser', evaluate: (v) => node.evaluate(v) };
  const worker: DifferentialLeg = {
    name: 'worker',
    evaluate: (v) => (v.id === 'v1' ? ok(3, 2) : v.id === 'v2' ? compileErr('LEX_Y') : runtimeErr('E2')),
  };
  const server: DifferentialLeg = {
    name: 'server',
    evaluate: (v) => (v.id === 'v1' ? ok(2, 1) : v.id === 'v2' ? compileErr('LEX_X') : runtimeErr('E1', 'execute', {}, 9)),
  };
  const progress: number[] = [];
  const report = await runDifferentialMatrix({
    vectors, legs: [browser, node, worker, server], referenceLeg: 'node',
    onProgress: (done) => progress.push(done),
  });
  assert.equal(report.vectorCount, 3);
  assert.deepEqual(report.legs, ['browser', 'node', 'worker', 'server']);
  assert.equal(report.referenceLeg, 'node');
  assert.equal(report.checkedCells, 9); // 3 向量 × 3 条非参考腿
  assert.deepEqual(progress, [1, 2, 3]);
  // worker：v1 值 + 步数两处，v2 诊断一处，v3 错误码一处 → 4 条发现
  const workerFindings = report.findings.filter((f) => f.leg === 'worker');
  assert.deepEqual(workerFindings.map((f) => `${f.vectorId}:${f.field}`), [
    'v1:value', 'v1:stats.steps', 'v2:diagnostics', 'v3:error.code',
  ]);
  // server：仅 v3 步数分叉
  const serverFindings = report.findings.filter((f) => f.leg === 'server');
  assert.deepEqual(serverFindings.map((f) => `${f.vectorId}:${f.field}`), ['v3:stats.steps']);
  assert.equal(serverFindings[0].reference, '2');
  assert.equal(serverFindings[0].actual, '9');
  assert.equal(report.findings.filter((f) => f.leg === 'browser').length, 0);
  const sWorker = report.summaries.find((s) => s.leg === 'worker')!;
  assert.deepEqual(
    { total: sWorker.total, ok: sWorker.ok, compileError: sWorker.compileError, runtimeError: sWorker.runtimeError, statsMissing: sWorker.statsMissing, findings: sWorker.findings },
    { total: 3, ok: 1, compileError: 1, runtimeError: 1, statsMissing: 0, findings: 4 },
  );
  const text = formatReport(report);
  assert.ok(text.includes('vectors=3'));
  assert.ok(text.includes('[v1] worker vs node · value'));
  assert.ok(text.includes('findings=5'));
});

test('runDifferentialMatrix：腿抛异常 → leg-error 兜底不中断，按 kind 记发现', async () => {
  const vectors: DifferentialVector[] = [{ id: 'a', source: '1' }, { id: 'b', source: '2' }];
  const node: DifferentialLeg = { name: 'node', evaluate: () => ok(1) };
  const flaky: DifferentialLeg = {
    name: 'flaky',
    evaluate: (v) => {
      if (v.id === 'a') throw new Error('boom');
      return ok(1);
    },
  };
  const report = await runDifferentialMatrix({ vectors, legs: [node, flaky], referenceLeg: 'node' });
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].vectorId, 'a');
  assert.equal(report.findings[0].field, 'kind');
  assert.equal(report.findings[0].actual, 'leg-error:boom');
  const s = report.summaries.find((x) => x.leg === 'flaky')!;
  assert.equal(s.legError, 1);
  assert.equal(s.ok, 1);
  // 腿自身异常与另一条腿也抛异常（kind 相同）不记分叉
  const flaky2: DifferentialLeg = { name: 'flaky2', evaluate: () => { throw new Error('also boom'); } };
  const report2 = await runDifferentialMatrix({ vectors: [vectors[0]], legs: [flaky, flaky2], referenceLeg: 'flaky' });
  assert.equal(report2.findings.length, 0);
});

test('runDifferentialMatrix 装配校验与 formatReport 截断', async () => {
  const leg: DifferentialLeg = { name: 'node', evaluate: () => ok(1) };
  const vector: DifferentialVector = { id: 'a', source: '1' };
  await assert.rejects(() => runDifferentialMatrix({ vectors: [], legs: [leg] }), RangeError);
  await assert.rejects(() => runDifferentialMatrix({ vectors: [vector], legs: [] }), RangeError);
  await assert.rejects(() => runDifferentialMatrix({ vectors: [vector], legs: [leg, { ...leg }] }), RangeError);
  await assert.rejects(() => runDifferentialMatrix({ vectors: [vector], legs: [leg], referenceLeg: 'nope' }), RangeError);
  await assert.rejects(() => runDifferentialMatrix({ vectors: [vector], legs: [leg], fields: [] }), RangeError);
  // 缺省参考腿：无 node 时取第一条
  const report = await runDifferentialMatrix({
    vectors: [{ id: 'a', source: '1' }],
    legs: [{ name: 'x', evaluate: () => ok(1) }, { name: 'y', evaluate: () => ok(2) }],
  });
  assert.equal(report.referenceLeg, 'x');
  const text = formatReport(report, { maxFindings: 1 });
  assert.ok(text.includes('first 1 of 1'));
  const report2 = await runDifferentialMatrix({
    vectors: [{ id: 'a', source: '1' }, { id: 'b', source: '2' }],
    legs: [{ name: 'x', evaluate: () => ok(1) }, { name: 'y', evaluate: () => ok(2) }],
  });
  const text2 = formatReport(report2, { maxFindings: 1 });
  assert.ok(text2.includes('... 1 more'));
  const clean = await runDifferentialMatrix({ vectors: [vector], legs: [leg] });
  assert.ok(formatReport(clean).includes('findings: none'));
  // statsMissing：ok / runtime-error 分支缺 stats 的向量按腿计数（compile-error 不计）
  const noStats: DifferentialLeg = { name: 'nostats', evaluate: () => ({ kind: 'ok', value: 1 }) };
  const r3 = await runDifferentialMatrix({
    vectors: [{ id: 'a', source: '1' }, { id: 'b', source: '2' }],
    legs: [leg, noStats],
  });
  assert.equal(r3.summaries.find((s) => s.leg === 'nostats')!.statsMissing, 2);
  assert.equal(r3.summaries.find((s) => s.leg === 'node')!.statsMissing, 0);
  assert.ok(formatReport(r3).includes('stats-missing'));
});
