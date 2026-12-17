/**
 * 第四阶段批 5：DSL 版本迁移（§14.1 升级前义务 / §14.2 变更治理 / §19「DSL 版本迁移」）。
 * 覆盖版本解析与升级分类、只读规划（兼容性检测 / 目标版本重编译 / 静态诊断 / 回归测试）、
 * 逐项阻断状态、人工确认写入闸门与乐观并发、存储集成与修订留痕。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lazyProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionValue, FunctionRegistrySnapshot, ProviderRead, SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import {
  applyLanguageMigration, classifyLanguageUpgrade, compareLanguageVersions, createExpressionStore,
  parseLanguageVersion, planLanguageMigration,
} from '@lowcode-expr/adapter';
import type {
  ExpressionDefinition, LanguageMigrationReport, LanguageMigrationRequest, LanguageMigrationTarget,
  MigrationRegressionCase,
} from '@lowcode-expr/adapter';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const STRING: TypeRef = { kind: 'primitive', name: 'string' };
const PAGE_SCHEMA: TypeRef = { kind: 'object', properties: { amount: { type: NUMBER }, title: { type: STRING } } };
const REGISTRY: FunctionRegistrySnapshot = registerStandardFunctions().buildSnapshot();

function makeScope() {
  const values: Record<string, unknown> = { page: { amount: 100, title: 'hello' } };
  return lazyProvider({
    namespaces: ['page'],
    read: (namespace, path): ProviderRead => {
      if (!(namespace in values)) return { status: 'missing' };
      let cur: unknown = values[namespace];
      for (const seg of path) {
        if (cur === null || typeof cur !== 'object' || !(seg in (cur as Record<string | number, unknown>))) {
          return { status: 'missing' };
        }
        cur = (cur as Record<string | number, unknown>)[seg];
      }
      return { status: 'ok', value: cur as ExpressionValue };
    },
    schema: (namespace) => (namespace === 'page' ? PAGE_SCHEMA : undefined),
    version: () => 1,
  });
}

function makePolicy(tenantId = 't1'): SecurityPolicy {
  return {
    tenantId,
    userId: 'svc-migrate',
    permissions: [],
    allowedNamespaces: ['page'],
    allowedFunctions: REGISTRY.definitions.map((d) => d.name),
    allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    maxExecutionTime: 500,
    policyVersion: 'v1',
  };
}

function makeGrant(profile: CapabilityGrant['profile'] = 'pure-sync', tenantId = 't1'): CapabilityGrant {
  return {
    subjectId: 'u1',
    tenantId,
    profile,
    namespaces: ['page'],
    functions: REGISTRY.definitions.map((d) => d.name),
    capabilities: ['read:page'],
    propertyRules: [{ namespace: 'page', pathPattern: '**', access: 'read' }],
    policyVersion: 'v1',
  };
}

function makeTarget(tenantId = 't1'): LanguageMigrationTarget {
  return { registry: REGISTRY, policy: makePolicy(tenantId), scope: makeScope() };
}

function makeDef(overrides: Partial<ExpressionDefinition> = {}): ExpressionDefinition {
  return {
    id: 'expr-1',
    tenantId: 't1',
    source: 'page.amount + 1',
    profile: 'pure-sync',
    expectedType: NUMBER,
    languageVersion: '1.0.0',
    schemaVersion: 's1',
    status: 'published',
    enabled: true,
    owner: 'alice',
    metadata: {},
    ...overrides,
  };
}

function okCase(
  expressionId: string,
  profile: CapabilityGrant['profile'],
  amount: number,
  expected: number | boolean,
  overrides: Partial<MigrationRegressionCase> = {},
): MigrationRegressionCase {
  return {
    expressionId,
    grant: makeGrant(profile),
    data: { page: { amount } },
    versions: { page: 1 },
    expected: { kind: 'ok', value: expected },
    ...overrides,
  };
}

test('版本解析与升级分类：数字点分归一（1.0 ≡ 1.0.0），非法串 fail-closed 为 invalid', () => {
  assert.deepEqual(parseLanguageVersion('1.0'), { major: 1, minor: 0, patch: 0 });
  assert.deepEqual(parseLanguageVersion('1.0.0'), { major: 1, minor: 0, patch: 0 });
  assert.deepEqual(parseLanguageVersion('2.10.3'), { major: 2, minor: 10, patch: 3 });
  for (const bad of ['', '1', '1.0.0.0', '1.02', 'v1.0', '1.0 ', '-1.0', '1.x', '1.0.0-beta']) {
    assert.equal(parseLanguageVersion(bad), null, bad);
  }
  assert.equal(compareLanguageVersions(parseLanguageVersion('1.9')!, parseLanguageVersion('1.10')!), -1);
  assert.equal(compareLanguageVersions(parseLanguageVersion('1.0')!, parseLanguageVersion('1.0.0')!), 0);

  assert.equal(classifyLanguageUpgrade('1.0.0', '1.0'), 'same');
  assert.equal(classifyLanguageUpgrade('1.0.0', '1.0.1'), 'patch');
  assert.equal(classifyLanguageUpgrade('1.0.0', '1.1.0'), 'minor');
  assert.equal(classifyLanguageUpgrade('1.9.0', '1.10.0'), 'minor');
  assert.equal(classifyLanguageUpgrade('1.0.0', '2.0.0'), 'major');
  assert.equal(classifyLanguageUpgrade('2.0.0', '1.9.9'), 'downgrade');
  assert.equal(classifyLanguageUpgrade('v1', '2.0.0'), 'invalid');
  assert.equal(classifyLanguageUpgrade('1.0.0', 'next'), 'invalid');
});

test('只读规划：正常升级 ready / skipped / 回归通过 / canApply，且不改定义与存储', () => {
  const defs: ExpressionDefinition[] = [
    makeDef({ id: 'd1', source: 'page.amount + 1', languageVersion: '1.0.0' }),
    makeDef({ id: 'd2', source: 'page.amount >= 50', profile: 'condition', expectedType: undefined, languageVersion: '1.0.0' }),
    makeDef({ id: 'd3', source: 'page.amount * 2', languageVersion: '2.0.0' }),
  ];
  const snapshotBefore = JSON.stringify(defs);
  const cases: MigrationRegressionCase[] = [
    okCase('d1', 'pure-sync', 41, 42, { id: 'c-d1' }),
    okCase('d2', 'condition', 50, true, { id: 'c-d2' }),
  ];
  const report = planLanguageMigration({
    tenantId: 't1',
    fromLanguageVersion: '1.0.0',
    toLanguageVersion: '2.0.0',
    definitions: defs,
    target: makeTarget(),
    regressionCases: cases,
  });
  assert.equal(report.tenantId, 't1');
  assert.equal(report.fromLanguageVersion, '1.0.0');
  assert.equal(report.toLanguageVersion, '2.0.0');
  assert.equal(report.upgradeKind, 'major');
  assert.equal(report.canApply, true);
  assert.deepEqual(report.blocking, []);
  assert.equal(report.readOnly, true);
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.entries), true);
  assert.deepEqual(report.entries.map((e) => e.expressionId), ['d1', 'd2', 'd3']);

  const [d1, d2, d3] = report.entries;
  assert.equal(d1.status, 'ready');
  assert.equal(d1.affected, true);
  assert.equal(d1.previousLanguageVersion, '1.0.0');
  assert.equal(d1.targetLanguageVersion, '2.0.0');
  assert.equal(d1.issues.length, 0);
  assert.equal(d1.reason, undefined);
  assert.ok(typeof d1.artifactSourceHash === 'string' && d1.artifactSourceHash.length === 64);
  assert.equal(d1.diagnostics.some((x) => x.severity === 'error'), false);
  assert.deepEqual(d1.regression, [{
    caseId: 'c-d1', expressionId: 'd1', passed: true, expected: 'ok:42', actual: 'ok:42',
  }]);

  assert.equal(d2.status, 'ready');
  assert.equal(d2.affected, true);
  assert.deepEqual(d2.regression, [{
    caseId: 'c-d2', expressionId: 'd2', passed: true, expected: 'ok:true', actual: 'ok:true',
  }]);

  assert.equal(d3.status, 'skipped');
  assert.equal(d3.affected, false);
  assert.deepEqual(d3.diagnostics, []);
  assert.deepEqual(d3.issues, []);
  assert.deepEqual(d3.regression, []);
  assert.equal(d3.artifactSourceHash, undefined);

  assert.deepEqual(report.summary, {
    total: 3,
    affected: 2,
    ready: 2,
    skipped: 1,
    blocked: 0,
    byStatus: { ready: 2, skipped: 1 },
    regressionTotal: 2,
    regressionFailed: 0,
  });
  assert.equal(JSON.stringify(defs), snapshotBefore);
});

test('逐项阻断：编译失败 / 类型缺口 / 冻结 / 回归失败 / 缺回归 / 高于目标 / 无法解析 / 定义非法', () => {
  const defs: ExpressionDefinition[] = [
    makeDef({ id: 'd-bad', source: 'page.amount >=', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-gap', expectedType: undefined, languageVersion: '1.0.0' }),
    makeDef({ id: 'd-frozen', status: 'frozen', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-reg', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-noreg', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-new', languageVersion: '3.0.0' }),
    // 版本串非法但定义形状合法（validateExpressionDefinition 只判非空串，版本格式由迁移工具判定）
    makeDef({ id: 'd-unsup', languageVersion: 'next' }),
    makeDef({ id: 'd-invalid', source: 123 as never, languageVersion: '1.0.0' }),
  ];
  const cases: MigrationRegressionCase[] = [
    okCase('d-gap', 'pure-sync', 100, 101, { id: 'c-gap' }),
    okCase('d-frozen', 'pure-sync', 100, 101, { id: 'c-frozen' }),
    okCase('d-reg', 'pure-sync', 100, 999, { id: 'c-reg' }),
  ];
  const report = planLanguageMigration({
    tenantId: 't1',
    fromLanguageVersion: '1.0.0',
    toLanguageVersion: '2.0.0',
    definitions: defs,
    target: makeTarget(),
    regressionCases: cases,
  });
  assert.equal(report.canApply, false);
  assert.equal(report.upgradeKind, 'major');
  const byId = new Map(report.entries.map((e) => [e.expressionId, e]));

  const bad = byId.get('d-bad')!;
  assert.equal(bad.status, 'compile-error');
  assert.equal(bad.affected, true);
  assert.ok(bad.diagnostics.some((x) => x.severity === 'error'));
  assert.deepEqual(bad.issues, ['compile-error']);
  assert.ok(bad.reason && bad.reason.length > 0);
  assert.equal(bad.artifactSourceHash, undefined);
  assert.deepEqual(bad.regression, []);

  const gap = byId.get('d-gap')!;
  assert.equal(gap.status, 'needs-expected-type');
  assert.deepEqual(gap.issues, ['expected-type-missing']);
  assert.ok(gap.artifactSourceHash);
  // 类型缺口不跳过回归：仍执行并如实记录
  assert.equal(gap.regression[0].passed, true);

  const frozen = byId.get('d-frozen')!;
  assert.equal(frozen.status, 'frozen');
  assert.deepEqual(frozen.issues, ['frozen-definition']);
  assert.equal(frozen.regression[0].passed, true);

  const reg = byId.get('d-reg')!;
  assert.equal(reg.status, 'regression-failed');
  assert.deepEqual(reg.issues, ['regression-failed:c-reg']);
  assert.deepEqual(reg.regression[0], {
    caseId: 'c-reg', expressionId: 'd-reg', passed: false, expected: 'ok:999', actual: 'ok:101',
  });

  const noreg = byId.get('d-noreg')!;
  assert.equal(noreg.status, 'regression-missing');
  assert.deepEqual(noreg.issues, ['regression-missing']);
  assert.equal(noreg.artifactSourceHash !== undefined, true);

  const newer = byId.get('d-new')!;
  assert.equal(newer.status, 'newer-version');
  assert.equal(newer.affected, false);
  assert.deepEqual(newer.issues, ['newer-version']);

  const unsup = byId.get('d-unsup')!;
  assert.equal(unsup.status, 'unsupported-version');
  assert.equal(unsup.affected, false);
  assert.deepEqual(unsup.issues, ['unsupported-version']);

  const invalid = byId.get('d-invalid')!;
  assert.equal(invalid.status, 'invalid-definition');
  assert.equal(invalid.affected, true);
  assert.equal(invalid.diagnostics[0].code, 'ARTIFACT_INVALID');
  assert.deepEqual(invalid.issues, ['invalid-definition']);

  assert.deepEqual(report.blocking, [
    'd-bad:compile-error',
    'd-frozen:frozen',
    'd-gap:needs-expected-type',
    'd-invalid:invalid-definition',
    'd-new:newer-version',
    'd-noreg:regression-missing',
    'd-reg:regression-failed',
    'd-unsup:unsupported-version',
  ]);
  assert.equal(report.summary.blocked, 8);
  assert.equal(report.summary.ready, 0);
  assert.equal(report.summary.regressionTotal, 3);
  assert.equal(report.summary.regressionFailed, 1);
  assert.deepEqual(report.summary.byStatus, {
    'compile-error': 1,
    'needs-expected-type': 1,
    frozen: 1,
    'invalid-definition': 1,
    'newer-version': 1,
    'regression-missing': 1,
    'regression-failed': 1,
    'unsupported-version': 1,
  });
});

test('回归用例口径：期望错误码 / 上下文失败（跨租户 grant）/ 键序规范化 / 缺回归默认阻断与显式放宽', () => {
  const defs: ExpressionDefinition[] = [
    makeDef({ id: 'd-div', source: 'page.amount / (page.amount - 100)', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-cross', languageVersion: '1.0.0' }),
    makeDef({ id: 'd-order', source: '{ b: page.amount, a: 1 }', profile: 'transform', expectedType: undefined, languageVersion: '1.0.0' }),
    makeDef({ id: 'd-nocase', languageVersion: '1.0.0' }),
  ];
  const cases: MigrationRegressionCase[] = [
    {
      id: 'c-div', expressionId: 'd-div', grant: makeGrant('pure-sync'), data: { page: { amount: 100 } },
      expected: { kind: 'error', code: 'DIVISION_BY_ZERO' },
    },
    {
      id: 'c-cross', expressionId: 'd-cross', grant: makeGrant('pure-sync', 't-other'), data: { page: { amount: 1 } },
      expected: { kind: 'ok', value: 2 },
    },
    {
      id: 'c-order', expressionId: 'd-order', grant: makeGrant('transform'), data: { page: { amount: 5 } },
      expected: { kind: 'ok', value: { a: 1, b: 5 } },
    },
  ];
  const request: LanguageMigrationRequest = {
    tenantId: 't1',
    fromLanguageVersion: '1.0.0',
    toLanguageVersion: '1.1.0',
    definitions: defs,
    target: makeTarget(),
    regressionCases: cases,
  };
  const report = planLanguageMigration(request);
  const byId = new Map(report.entries.map((e) => [e.expressionId, e]));
  assert.equal(report.upgradeKind, 'minor');
  assert.equal(report.canApply, false);

  const div = byId.get('d-div')!;
  assert.equal(div.status, 'ready');
  assert.deepEqual(div.regression[0], {
    caseId: 'c-div', expressionId: 'd-div', passed: true,
    expected: 'error:DIVISION_BY_ZERO', actual: 'error:DIVISION_BY_ZERO',
  });

  const cross = byId.get('d-cross')!;
  assert.equal(cross.status, 'regression-failed');
  assert.equal(cross.regression[0].passed, false);
  assert.equal(cross.regression[0].actual, 'context-error:CONTEXT_INVALID');
  assert.equal(cross.regression[0].expected, 'ok:2');

  const order = byId.get('d-order')!;
  assert.equal(order.status, 'ready');
  assert.equal(order.regression[0].passed, true);
  assert.equal(order.regression[0].expected, 'ok:{"a":1,"b":5}');
  assert.equal(order.regression[0].actual, 'ok:{"a":1,"b":5}');

  const nocase = byId.get('d-nocase')!;
  assert.equal(nocase.status, 'regression-missing');

  // 显式放宽：requireRegressionForAffected=false → 无回归用例也可 ready
  const relaxed = planLanguageMigration({ ...request, requireRegressionForAffected: false });
  const relaxedById = new Map(relaxed.entries.map((e) => [e.expressionId, e]));
  assert.equal(relaxedById.get('d-nocase')!.status, 'ready');
  assert.deepEqual(relaxedById.get('d-nocase')!.issues, []);
  assert.equal(relaxedById.get('d-cross')!.status, 'regression-failed');
  assert.equal(relaxed.canApply, false);
});

test('报告级阻断：同版 / 降级 / 版本非法 / 目标版本非法；目标版本编译时语言版本透传产物', () => {
  const def = makeDef({ id: 'd1', languageVersion: '1.0.0' });
  const same = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '1.0', definitions: [def],
    target: makeTarget(), regressionCases: [okCase('d1', 'pure-sync', 1, 2)],
  });
  assert.equal(same.upgradeKind, 'same');
  assert.equal(same.canApply, false);
  assert.deepEqual(same.blocking, ['no-version-change']);

  const down = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '2.0.0', toLanguageVersion: '1.0.0',
    definitions: [makeDef({ id: 'd1', languageVersion: '2.0.0' })],
    target: makeTarget(), regressionCases: [okCase('d1', 'pure-sync', 1, 2)],
  });
  assert.equal(down.upgradeKind, 'downgrade');
  assert.equal(down.canApply, false);
  assert.deepEqual(down.blocking, ['downgrade-not-allowed', 'd1:newer-version']);
  assert.equal(down.entries[0].status, 'newer-version');

  const badFrom = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: 'v1', toLanguageVersion: '2.0.0', definitions: [def],
    target: makeTarget(), regressionCases: [okCase('d1', 'pure-sync', 1, 2)],
  });
  assert.equal(badFrom.upgradeKind, 'invalid');
  assert.equal(badFrom.canApply, false);
  assert.ok(badFrom.blocking.includes('invalid-language-version'));

  const badTo = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: 'next', definitions: [def],
    target: makeTarget(),
  });
  assert.equal(badTo.upgradeKind, 'invalid');
  assert.equal(badTo.canApply, false);
  assert.deepEqual(badTo.blocking, ['invalid-language-version', 'd1:unsupported-version']);
  assert.deepEqual(badTo.entries[0].issues, ['unsupported-target-version']);

  // 目标版本透传：编译成功条目的产物哈希存在；ready 定义被重新编译为目标版本
  const okReport = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '1.2.3', definitions: [def],
    target: makeTarget(), regressionCases: [okCase('d1', 'pure-sync', 1, 2)],
  });
  assert.equal(okReport.upgradeKind, 'minor');
  assert.equal(okReport.canApply, true);
  assert.equal(okReport.entries[0].status, 'ready');
});

test('请求校验 fail-closed：跨租户定义 / 重复 id / policy 租户不一致 / 回归用例引用未知定义 / 字段类型', () => {
  const base: LanguageMigrationRequest = {
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: [makeDef()], target: makeTarget(), regressionCases: [okCase('expr-1', 'pure-sync', 1, 2)],
  };
  assert.throws(() => planLanguageMigration(null as never), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, tenantId: '' }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, fromLanguageVersion: '' }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, toLanguageVersion: '' }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, definitions: 'x' as never }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, definitions: [makeDef({ tenantId: 't2' })] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, definitions: [makeDef(), makeDef()] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, target: { ...makeTarget(), policy: makePolicy('t2') } }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, target: { ...makeTarget(), registry: null as never } }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, target: null as never }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [okCase('unknown', 'pure-sync', 1, 2)] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [{ ...okCase('expr-1', 'pure-sync', 1, 2), grant: null as never }] }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [{ ...okCase('expr-1', 'pure-sync', 1, 2), versions: { page: NaN } }] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [{ ...okCase('expr-1', 'pure-sync', 1, 2), expected: { kind: 'nope' } as never }] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [{ ...okCase('expr-1', 'pure-sync', 1, 2), expected: { kind: 'ok' } as never }] }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, regressionCases: [{ ...okCase('expr-1', 'pure-sync', 1, 2), expected: { kind: 'error', code: '' } }] }), TypeError);
  assert.throws(() => planLanguageMigration({ ...base, requireExpectedTypeProfiles: ['sync' as never] }), RangeError);
  assert.throws(() => planLanguageMigration({ ...base, requireRegressionForAffected: 'yes' as never }), TypeError);
});

test('applyLanguageMigration：confirm 闸门 / canApply 闸门 / 乐观并发与 frozen / 写入成功与修订留痕', () => {
  const store = createExpressionStore(() => 1000);
  assert.equal(store.saveDefinition(makeDef({ id: 'd1', languageVersion: '1.0.0' })).ok, true);
  assert.equal(store.saveDefinition(makeDef({ id: 'd2', languageVersion: '2.0.0' })).ok, true);
  assert.equal(store.saveDefinition(makeDef({ id: 'd1', tenantId: 't2', languageVersion: '1.0.0' })).ok, true);

  const baseReport = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: store.listDefinitions('t1'), target: makeTarget(),
    regressionCases: [okCase('d1', 'pure-sync', 100, 101)],
  });
  assert.equal(baseReport.canApply, true);
  assert.equal(baseReport.entries.find((e) => e.expressionId === 'd1')!.status, 'ready');
  assert.equal(baseReport.entries.find((e) => e.expressionId === 'd2')!.status, 'skipped');

  // 闸门 1：人工确认必须显式为 true
  assert.throws(() => applyLanguageMigration(store, baseReport, { confirm: false, author: 'migrator' }), RangeError);
  assert.throws(() => applyLanguageMigration(store, baseReport, { confirm: 'yes' as never, author: 'migrator' }), RangeError);
  assert.throws(() => applyLanguageMigration(store, baseReport, { confirm: true, author: '' }), TypeError);
  assert.throws(() => applyLanguageMigration(null as never, baseReport, { confirm: true, author: 'a' }), TypeError);
  assert.throws(() => applyLanguageMigration(store, null as never, { confirm: true, author: 'a' }), TypeError);
  assert.throws(() => applyLanguageMigration(store, baseReport, null as never), TypeError);
  assert.equal(store.getDefinition('t1', 'd1')!.languageVersion, '1.0.0');

  // 闸门 2：报告 canApply=false 一律拒绝，不写任何行
  const blockedReport = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: store.listDefinitions('t1'), target: makeTarget(),
  });
  assert.equal(blockedReport.canApply, false);
  const blockedRes = applyLanguageMigration(store, blockedReport, { confirm: true, author: 'migrator' });
  assert.equal(blockedRes.ok, false);
  if (!blockedRes.ok) {
    assert.equal(blockedRes.error.code, 'ARTIFACT_INVALID');
    assert.equal(blockedRes.error.phase, 'artifact');
    assert.equal(blockedRes.error.details?.field, 'report');
  }
  assert.equal(store.getDefinition('t1', 'd1')!.languageVersion, '1.0.0');
  assert.equal(store.listRevisions('t1', 'd1').length, 0);

  // 成功写入：只动 ready 定义，skipped 保留；写语言版本、updatedAt、lastCompiledArtifactHash 并留修订
  const res = applyLanguageMigration(store, baseReport, { confirm: true, author: 'migrator', clock: () => 5000 });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.value, {
      tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
      updated: ['d1'], skipped: ['d2'], updatedAt: 5000,
    });
  }
  const d1 = store.getDefinition('t1', 'd1')!;
  assert.equal(d1.languageVersion, '2.0.0');
  assert.equal(d1.metadata.updatedAt, 5000);
  assert.equal(d1.metadata.lastCompiledArtifactHash, baseReport.entries.find((e) => e.expressionId === 'd1')!.artifactSourceHash);
  const revs = store.listRevisions('t1', 'd1');
  assert.equal(revs.length, 1);
  assert.equal(revs[0].author, 'migrator');
  assert.equal(revs[0].definition?.languageVersion, '2.0.0');
  assert.equal(store.listRevisions('t1', 'd2').length, 0);
  assert.equal(store.getDefinition('t2', 'd1')!.languageVersion, '1.0.0');
  // 再次规划：全部 skipped、无阻断 → 可应用但更新列表为空
  const replan = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: store.listDefinitions('t1'), target: makeTarget(),
  });
  assert.equal(replan.canApply, true);
  assert.equal(replan.summary.skipped, 2);
  const reapply = applyLanguageMigration(store, replan, { confirm: true, author: 'migrator', clock: () => 6000 });
  assert.equal(reapply.ok, true);
  if (reapply.ok) assert.deepEqual(reapply.value.updated, []);
  assert.equal(store.listRevisions('t1', 'd1').length, 1);

  // 乐观并发：报告生成后定义版本被改动 → stale-definition 拒绝
  const store2 = createExpressionStore();
  store2.saveDefinition(makeDef({ id: 'd1', languageVersion: '1.0.0' }));
  const plan2 = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: store2.listDefinitions('t1'), target: makeTarget(),
    regressionCases: [okCase('d1', 'pure-sync', 100, 101)],
  });
  assert.equal(plan2.canApply, true);
  store2.saveDefinition(makeDef({ id: 'd1', languageVersion: '1.5.0' }));
  const stale = applyLanguageMigration(store2, plan2, { confirm: true, author: 'migrator' });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.error.code, 'ARTIFACT_INVALID');
    assert.equal(stale.error.details?.reason, 'stale-definition');
    assert.equal(stale.error.details?.expressionId, 'd1');
  }
  assert.equal(store2.getDefinition('t1', 'd1')!.languageVersion, '1.5.0');

  // 冻结：报告生成后定义被冻结（版本未变）→ frozen-definition 拒绝
  const store3 = createExpressionStore();
  store3.saveDefinition(makeDef({ id: 'd1', languageVersion: '1.0.0' }));
  const plan3 = planLanguageMigration({
    tenantId: 't1', fromLanguageVersion: '1.0.0', toLanguageVersion: '2.0.0',
    definitions: store3.listDefinitions('t1'), target: makeTarget(),
    regressionCases: [okCase('d1', 'pure-sync', 100, 101)],
  });
  store3.saveDefinition(makeDef({ id: 'd1', languageVersion: '1.0.0', status: 'frozen' }));
  const frozenRes = applyLanguageMigration(store3, plan3, { confirm: true, author: 'migrator' });
  assert.equal(frozenRes.ok, false);
  if (!frozenRes.ok) {
    assert.equal(frozenRes.error.details?.reason, 'frozen-definition');
  }
  assert.equal(store3.getDefinition('t1', 'd1')!.languageVersion, '1.0.0');

  // 缺失定义：报告与存储不一致（存储无此定义）→ definition-not-found 拒绝
  const store4 = createExpressionStore();
  const missingRes = applyLanguageMigration(store4, baseReport, { confirm: true, author: 'migrator' });
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.equal(missingRes.error.details?.reason, 'definition-not-found');
  }
});
