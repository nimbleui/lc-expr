/**
 * Golden vectors 运行器（附录 G.3）：同一份 vectors 逐条跑引擎，
 * 编译期比对 diagnostics[].code/severity/phase/params，运行期比对 value/error.code/error.phase/error.details。
 * oracle 是冻结的 vectors（由附录 A/E 逐行导出），不是宿主 JS。
 * 末尾另有一条全库对账：T1-ROUND-01 的产物 JSON 往返等价（§4.4.1 不变量 5 × §4.4.2 九项）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExpressionEngine, snapshotProvider, serializeAst,
} from '@lowcode-expr/core';
import type { CapabilityGrant, ExpressionProfile } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { assertDiagnostics, assertRuntime, semanticsVectors } from '@lowcode-expr/testkit';

const registry = registerStandardFunctions().buildSnapshot();
const policy = {
  tenantId: 't-v',
  policyVersion: 'v1',
  userId: 'svc-vector',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map(d => d.name),
  allowedProperties: [
    { namespace: 'page', pathPattern: '**', access: 'read' as const },
    { namespace: 'form', pathPattern: '**', access: 'read' as const },
    { namespace: 'env', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's-v', tenantId: 't-v', profile: 'transform',
  namespaces: ['page', 'form', 'env'],
  functions: policy.allowedFunctions,
  capabilities: [], propertyRules: policy.allowedProperties,
  policyVersion: 'v1',
};

interface Vector {
  id: string;
  source: string;
  profile?: ExpressionProfile;
  data?: Record<string, unknown>;
  expect: {
    ok?: boolean; value?: unknown; valueUndefined?: boolean;
    errorCode?: string; errorPhase?: string; errorDetails?: Record<string, string | number | boolean>;
    compileError?: string; params?: Record<string, string | number | boolean>; warning?: string;
    /** 反向断言腿（A.2 注「无 warning 与有 warning 分别断言」）：编译诊断里不得出现该码的 warning */
    noWarning?: string;
  };
}

for (const v of semanticsVectors.vectors as Vector[]) {
  test(`vector ${v.id}: ${v.source}`, () => {
    const profile = v.profile ?? 'transform';
    const scope = snapshotProvider({
      values: { page: v.data ?? {}, form: {}, env: {} },
      versions: { page: 1, form: 1, env: 1 },
    });
    const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
    const compiled = engine.compile(v.source, { profile });
    if (v.expect.compileError !== undefined) {
      assert.equal(compiled.success, false, `expected compile failure ${v.expect.compileError}`);
      const problems = assertDiagnostics(compiled.diagnostics.filter(d => d.severity === 'error'), [{ code: v.expect.compileError, params: v.expect.params }]);
      assert.deepEqual(problems, [], problems.join('; '));
      return;
    }
    if (v.expect.warning !== undefined) {
      assert.equal(compiled.diagnostics.some(d => d.code === v.expect.warning && d.severity === 'warning'), true, `expected warning ${v.expect.warning}`);
    }
    if (v.expect.noWarning !== undefined) {
      assert.equal(compiled.diagnostics.some(d => d.code === v.expect.noWarning && d.severity === 'warning'), false, `unexpected warning ${v.expect.noWarning}`);
    }
    assert.equal(compiled.success, true, `compile failed: ${compiled.diagnostics.map(d => d.code + ':' + d.message).join('; ')}`);
    if (!compiled.artifact) return;
    const ctx = engine.createContext({
      profile, grant: { ...grant, profile }, scope,
      expression: compiled.artifact, traceId: `trace-${v.id}`, tenantId: 't-v',
    });
    assert.equal(ctx.ok, true);
    if (!ctx.ok) return;
    const result = engine.evaluateSync(compiled.artifact, ctx.value);
    const problems = assertRuntime(result, {
      ok: v.expect.ok ?? true,
      value: v.expect.valueUndefined ? undefined : v.expect.value,
      errorCode: v.expect.errorCode,
      errorPhase: v.expect.errorPhase,
      errorDetails: v.expect.errorDetails,
    });
    if (v.expect.valueUndefined) {
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.value, undefined);
    }
    assert.deepEqual(problems, [], problems.join('; '));
  });
}

/**
 * T1-ROUND-01 全库对账（§4.4.1 不变量 5 + §4.4.2 九项 + §4.4.3 wire 编码）：
 * 每一条能编译成功的 vector，其产物都必须经 serializeAst → JSON 文本 → JSON.parse → loadArtifact 原样回到引擎手里。
 * 为什么整库跑而不是抽样：往返等价是"四端可比"的地基——产物是落库与 Worker 投递的唯一载体，
 * 任一种构造在 wire 上退化（字面量未走 encodeLiteral、结构记录被当成节点、undefined 与 null 混淆），
 * 都只在具体构造上出现，单条样例会漏；而 vectors 恰好是附录 A 逐构造的冻结集，覆盖面就是它的价值。
 * 与尺度自检的分工：本用例是"引擎不得拒绝自己产物"的直接守门人——把编译面尺度自检整段废掉，
 * vector ERR-ast-depth-limit 就会 compile 成功而产物过不了 §4.4.2④，本用例随之翻红（变异 M1/M2 实测）；
 * 反向的"越界必须在编译面被拒"那一半由 core/test/boundary.test.ts 的规模预算段与同一条 vector 负责。
 * 两边合起来才是 F-83 的完整断言面：一条锁住拒绝与形态，一条锁住放行后仍可持久化投递。
 * 分母只统计 compile 成功的 vector；期望编译失败的条目由上面的逐条用例负责，重复断言只会掩盖计数漂移。
 */
test('T1-ROUND-01：全库产物 JSON 往返等价（compile → serialize → loadArtifact）', () => {
  const vectors = semanticsVectors.vectors as Vector[];
  let compiledOk = 0;
  let compileFailed = 0;
  const problems: string[] = [];
  for (const v of vectors) {
    const profile = v.profile ?? 'transform';
    const scope = snapshotProvider({
      values: { page: v.data ?? {}, form: {}, env: {} },
      versions: { page: 1, form: 1, env: 1 },
    });
    const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
    const compiled = engine.compile(v.source, { profile });
    if (!compiled.success || !compiled.artifact) {
      compileFailed++;
      continue;
    }
    compiledOk++;
    // JSON 文本这一跳不能省：它同时压测 encodeLiteral 的 wire 形态与结构记录的字段可序列化性
    const wire = JSON.parse(JSON.stringify({ ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) }));
    const loaded = engine.loadArtifact(wire);
    if (!loaded.ok) {
      problems.push(`${v.id}: ${loaded.error.code} ${JSON.stringify(loaded.error.details ?? {})}`);
      continue;
    }
    // 往返后语义等价：同一 scope 下求值必须与往返前同值（含同为失败分支时的码一致）
    // 往返后语义等价：各自装配一份 ExecutionContext（同一 ctx 跑两次会让 §13.1 的预算与 Trace 记账串味，
    // 比较结果就会被"第二遍先撞限额"污染），再比同 scope 下的求值结果
    const ctxFor = (expr: NonNullable<typeof compiled.artifact>) => engine.createContext({
      profile, grant: { ...grant, profile }, scope,
      expression: expr, traceId: `round-${v.id}`, tenantId: 't-v',
    });
    const ctxBefore = ctxFor(compiled.artifact);
    const ctxAfter = ctxFor(loaded.value);
    if (!ctxBefore.ok) { problems.push(`${v.id}: context(before) ${ctxBefore.error.code}`); continue; }
    if (!ctxAfter.ok) { problems.push(`${v.id}: context(after) ${ctxAfter.error.code}`); continue; }
    const before = engine.evaluateSync(compiled.artifact, ctxBefore.value);
    const after = engine.evaluateSync(loaded.value, ctxAfter.value);
    const text = (r: typeof before) => (r.ok ? `v:${JSON.stringify(r.value)}` : `e:${r.error.code}`);
    if (text(before) !== text(after)) problems.push(`${v.id}: ${text(before)} !== ${text(after)}`);
  }
  assert.deepEqual(problems, [], problems.join('; '));
  // 正对照：证明"往返全通过"不是因为一条都没进循环（计数自洽 + 分母非零）
  assert.equal(compiledOk + compileFailed, vectors.length);
  assert.ok(compiledOk > 0, 'no compiled vector reached the round-trip path');
});