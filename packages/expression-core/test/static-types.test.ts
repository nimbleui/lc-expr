/**
 * 第三阶段批 1：静态类型检查（§9.2）——普通实参逐位静态核对。
 * 口径：warning 级 TYPE_MISMATCH（§9.2 规则 3 可恢复诊断），镜像运行期浅判据
 * （argAlwaysRejected ⇔ 运行期必然 INVALID_ARGUMENT），运行期通道原样保留
 * （金样 ERR-arg-type / ERR-arg-count 冻结了 function 阶段，附录 E 阶段列不动）。
 * unknown/any 静默放行不得 warning 兜底（§13.2 规则 8）；个数核对留运行期。
 * 版本面：compilerVersion 1.1.0（编译结论 diagnostics 面变化，§14.1 Minor），
 * runtimeVersion 不动（求值语义零改动）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExpressionEngine, snapshotProvider, createRegistryBuilder, COMPILER_VERSION, RUNTIME_VERSION } from '@lowcode-expr/core';
import type { CapabilityGrant, Diagnostic, FunctionDefinition, ScopeProvider, TypeRef } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const baseRegistry = registerStandardFunctions().buildSnapshot();
const fns = baseRegistry.definitions.map(d => d.name);
const policy = {
  tenantId: 't-st', policyVersion: 'v1', userId: 'u', permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: fns,
  allowedProperties: [{ namespace: 'page', pathPattern: '**', access: 'read' as const }],
  maxExecutionTime: 500,
};
const grant: CapabilityGrant = {
  subjectId: 's', tenantId: 't-st', profile: 'transform',
  namespaces: ['page', 'form', 'env'], functions: fns, capabilities: [],
  propertyRules: policy.allowedProperties, policyVersion: 'v1',
};

/** 无 Schema 的普通 scope：page.x 一律 unknown（静态核对必须静默放行） */
function plainScope(values: Record<string, unknown> = {}) {
  return snapshotProvider({ values: { page: values, form: {}, env: {} }, versions: { page: 1, form: 1, env: 1 } });
}

/** 带 page Schema 的 scope：x 的类型由入参声明（封闭对象，单键 x） */
function schemaScope(xType: TypeRef, values: Record<string, unknown> = {}): ScopeProvider {
  const inner = plainScope(values);
  const schema: TypeRef = { kind: 'object', properties: { x: { type: xType } } };
  return {
    namespaces: () => ['page', 'form', 'env'],
    read: (ns, path) => inner.read(ns, path),
    schema: (ns) => (ns === 'page' ? schema : undefined),
    version: (ns, path) => inner.version(ns, path),
  };
}

function engineWith(scope: ScopeProvider, registry = baseRegistry) {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
}

const warningsOf = (ds: readonly Diagnostic[]) =>
  ds.filter(d => d.code === 'TYPE_MISMATCH' && d.severity === 'warning');

test('trim(1)：warning 不阻断编译，span 钉违反侧实参，运行期仍 INVALID_ARGUMENT(function)', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile('trim(1)', { profile: 'transform' });
  assert.equal(c.success, true);
  assert.ok(c.artifact);
  const ws = warningsOf(c.diagnostics);
  assert.equal(ws.length, 1);
  const w = c.diagnostics.find(d => d.code === 'TYPE_MISMATCH' && d.severity === 'warning')!;
  assert.equal(w.phase, 'type');
  assert.equal('trim(1)'.slice(w.span!.start.offset, w.span!.end.offset), '1');
  assert.equal(w.params?.name, 'trim');
  assert.equal(w.params?.param, 'value');
  assert.equal(w.params?.index, 0);
  assert.deepEqual(w.expected, { kind: 'primitive', name: 'string' });
  assert.deepEqual(w.actual, { kind: 'primitive', name: 'number' });
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope: plainScope(), expression: c.artifact, traceId: 't1', tenantId: 't-st' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'INVALID_ARGUMENT');
    assert.equal(r.error.phase, 'function');
  }
});

test('trim(page.x) 无 Schema → unknown 静默放行，零 warning（§13.2 规则 8 不得兜底）', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile('trim(page.x)', { profile: 'transform' });
  assert.equal(c.success, true);
  assert.equal(warningsOf(c.diagnostics).length, 0);
});

test('Schema 声明 string → 零 warning；声明 number → warning（类型来源表 §9.2）', () => {
  const ok = engineWith(schemaScope({ kind: 'primitive', name: 'string' })).compile('trim(page.x)', { profile: 'transform' });
  assert.equal(ok.success, true);
  assert.equal(warningsOf(ok.diagnostics).length, 0);
  const bad = engineWith(schemaScope({ kind: 'primitive', name: 'number' })).compile('trim(page.x)', { profile: 'transform' });
  assert.equal(bad.success, true);
  assert.equal(warningsOf(bad.diagnostics).length, 1);
});

test('any 形参豁免：toString(null) / toNumber(\'abc\') 零 warning（A.7 定义内语义）', () => {
  const engine = engineWith(plainScope());
  for (const src of ['toString(null)', "toNumber('abc')", 'isEmpty(undefined)', 'jsonStringify(null)']) {
    const c = engine.compile(src, { profile: 'transform' });
    assert.equal(c.success, true, src);
    assert.equal(warningsOf(c.diagnostics).length, 0, src);
  }
});

test('逐位定位：substring(\'a\', \'b\') 只告警第 1 位（start），span 钉 \'b\'', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile("substring('a', 'b')", { profile: 'transform' });
  assert.equal(c.success, true);
  const ws = warningsOf(c.diagnostics);
  assert.equal(ws.length, 1);
  const w = c.diagnostics.find(d => d.code === 'TYPE_MISMATCH' && d.severity === 'warning')!;
  assert.equal(w.params?.param, 'start');
  assert.equal(w.params?.index, 1);
  assert.equal("substring('a', 'b')".slice(w.span!.start.offset, w.span!.end.offset), "'b'");
});

test('空值闸镜像：trim(null) 告警；nullable+union 含 null 的形参收 null 不告警', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile('trim(null)', { profile: 'transform' });
  assert.equal(warningsOf(c.diagnostics).length, 1);

  // 自定义函数：nullable=true 且类型 union[string,null] —— 运行期两道闸都放行 null
  const nullableFn: FunctionDefinition = {
    name: 'nullableTrim', version: '1.0.0', description: 'nullable stub', category: 'test',
    params: [{ name: 'v', type: { kind: 'union', members: [{ kind: 'primitive', name: 'string' }, { kind: 'primitive', name: 'null' }] }, required: true, nullable: true }],
    returns: { kind: 'primitive', name: 'string' },
    pure: true, async: false, trust: 'builtin',
    allowedProfiles: ['transform', 'pure-sync', 'condition', 'template', 'validator'],
    requiredCapabilities: [], cost: 1,
    execute: ([v]) => (v === null ? '' : String(v)),
  };
  // 同形但 nullable=false：运行期空值闸拒 null（即使类型 union 含 null）
  const strictFn: FunctionDefinition = { ...nullableFn, name: 'strictTrim', params: [{ ...nullableFn.params[0], nullable: false }] };
  const builder = createRegistryBuilder();
  for (const f of [...baseRegistry.definitions, nullableFn, strictFn]) {
    const r = builder.register(f);
    assert.equal(r.ok, true, f.name);
  }
  const registry = builder.buildSnapshot();
  const e2 = createExpressionEngine({
    languageVersion: '1.0', registry,
    policy: { ...policy, allowedFunctions: registry.definitions.map(d => d.name) },
    scope: plainScope(),
  });
  const okC = e2.compile('nullableTrim(null)', { profile: 'transform' });
  assert.equal(okC.success, true);
  assert.equal(warningsOf(okC.diagnostics).length, 0);
  const badC = e2.compile('strictTrim(null)', { profile: 'transform' });
  assert.equal(warningsOf(badC.diagnostics).length, 1);
});

test('union 实参 every 口径：string|number 对 string 形参不告警（运行期可能接受）；null|undefined 告警', () => {
  const mixed = engineWith(schemaScope({ kind: 'union', members: [{ kind: 'primitive', name: 'string' }, { kind: 'primitive', name: 'number' }] })).compile('trim(page.x)', { profile: 'transform' });
  assert.equal(mixed.success, true);
  assert.equal(warningsOf(mixed.diagnostics).length, 0);
  const nullish = engineWith(schemaScope({ kind: 'union', members: [{ kind: 'primitive', name: 'null' }, { kind: 'primitive', name: 'undefined' }] })).compile('trim(page.x)', { profile: 'transform' });
  assert.equal(warningsOf(nullish.diagnostics).length, 1);
});

test('管道注入首参位：1 |> trim 告警且 span 钉输入；\'a\' |> trim 零 warning', () => {
  const engine = engineWith(plainScope());
  const bad = engine.compile('1 |> trim', { profile: 'transform' });
  assert.equal(bad.success, true);
  const ws = warningsOf(bad.diagnostics);
  assert.equal(ws.length, 1);
  const w = bad.diagnostics.find(d => d.code === 'TYPE_MISMATCH' && d.severity === 'warning')!;
  assert.equal(w.params?.index, 0);
  assert.equal('1 |> trim'.slice(w.span!.start.offset, w.span!.end.offset), '1');
  const ok = engine.compile("'a' |> trim", { profile: 'transform' });
  assert.equal(warningsOf(ok.diagnostics).length, 0);
});

test('高阶函数非 lambda 位：map(1, x => x) 的 arr 位告警（number 对 array）', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile('map(1, x => x)', { profile: 'transform' });
  assert.equal(c.success, true);
  const ws = warningsOf(c.diagnostics);
  assert.equal(ws.length, 1);
  assert.equal(ws[0].params?.param, 'arr');
});

test('个数核对留运行期：trim() 编译零 warning，运行期 INVALID_ARGUMENT（金样 ERR-arg-count 通道）', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile('trim()', { profile: 'transform' });
  assert.equal(c.success, true);
  assert.equal(warningsOf(c.diagnostics).length, 0);
  if (!c.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope: plainScope(), expression: c.artifact, traceId: 't2', tenantId: 't-st' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(c.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'INVALID_ARGUMENT');
});

test('合法调用零 warning：trim(\'a\') / substring(\'a\', 1) / map(page.rows, x => x)', () => {
  const engine = engineWith(plainScope());
  for (const src of ["trim('a')", "substring('a', 1)", 'map(page.rows, x => x)']) {
    const c = engine.compile(src, { profile: 'transform' });
    assert.equal(c.success, true, src);
    assert.equal(warningsOf(c.diagnostics).length, 0, src);
  }
});

test('浅判据同形运行期：object/array 实参只判容器种类，不递字段/元素（深口径是假阳性）', () => {
  const engine = engineWith(plainScope());
  // get 的 obj 形参是 object：{a:1} 无 valid 键也不告警（运行期 argumentTypeOk 只判种类）
  // join 的 arr 形参是 array：元素 number 对 element 无声明也不告警
  for (const src of ["get({a:1}, 'a')", "join([1,2], ',')"]) {
    const c = engine.compile(src, { profile: 'transform' });
    assert.equal(c.success, true, src);
    assert.equal(warningsOf(c.diagnostics).length, 0, src);
  }
});

test('管道形参位偏移：\'a\' |> substring(0, \'b\') 恰一条 warning 钉 end 位（index=2）', () => {
  const engine = engineWith(plainScope());
  const c = engine.compile("'a' |> substring(0, 'b')", { profile: 'transform' });
  assert.equal(c.success, true);
  const ws = warningsOf(c.diagnostics);
  assert.equal(ws.length, 1);
  assert.equal(ws[0].params?.param, 'end');
  assert.equal(ws[0].params?.index, 2);
});

test('版本面：compilerVersion=1.3.0、runtimeVersion=1.2.0（1.3.0 可变绑定/控制流/异常/递归/函数属性，§14.1）', () => {
  assert.equal(COMPILER_VERSION, '1.3.0');
  assert.equal(RUNTIME_VERSION, '1.2.0');
  const engine = engineWith(plainScope());
  const c = engine.compile('trim(1)', { profile: 'transform' });
  assert.ok(c.artifact);
  if (c.artifact) {
    assert.equal(c.artifact.compilerVersion, '1.3.0');
    assert.equal(c.artifact.runtimeVersion, '1.2.0');
  }
});