/**
 * 1.2.0 一期：DSL 函数值（箭头函数作为一等值）+ `const name = value; body` 声明表达式。
 * 覆盖词法/语法、作用域与遮蔽、类型推导、解释器闭包调用、值模型与访问器、产物往返与契约表。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_NODE_KINDS, childrenOf, createExpressionEngine, lex, serializeAst, snapshotProvider,
} from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionNode, ExpressionValue, Result, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();

const policy = {
  tenantId: 't-1',
  policyVersion: '2026-12-14.1',
  userId: 'svc-test',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map(d => d.name),
  allowedProperties: [
    { namespace: 'page', pathPattern: '**', access: 'read' as const },
    { namespace: 'form', pathPattern: '**', access: 'read' as const },
    { namespace: 'env', pathPattern: '**', access: 'read' as const },
  ],
  maxExecutionTime: 50,
};

const grant: CapabilityGrant = {
  subjectId: 's-1',
  tenantId: 't-1',
  profile: 'transform',
  namespaces: ['page', 'form', 'env'],
  functions: registry.definitions.map(d => d.name),
  capabilities: [],
  propertyRules: policy.allowedProperties,
  policyVersion: policy.policyVersion,
};

const pageData = {
  user: { age: 20, enabled: true, name: 'Tom' },
  rows: [{ age: 17, name: 'a' }, { age: 20, name: 'b' }, { age: 30, name: 'c' }],
  price: 10,
  quantity: 3,
  n: 5,
};

function makeScope(data: Record<string, unknown> = { page: pageData }) {
  return snapshotProvider({
    values: { page: {}, form: {}, env: {}, ...data },
    versions: { page: 1, form: 1, env: 1 },
  });
}

function makeEngine(scope = makeScope()) {
  return createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
}

function compileWith(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' | 'async-read' = 'transform') {
  const scope = makeScope();
  const engine = makeEngine(scope);
  return { engine, scope, compiled: engine.compile(source, { profile }) };
}

function run(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' | 'async-read' = 'transform'): Result<ExpressionValue> {
  const scope = makeScope();
  const engine = makeEngine(scope);
  const compiled = engine.compile(source, { profile });
  if (!compiled.success) {
    return { ok: false, error: { code: compiled.diagnostics[0].code, message: compiled.diagnostics[0].message, phase: 'execute', retryable: false } };
  }
  const ctx = engine.createContext({
    profile,
    grant: { ...grant, profile },
    scope,
    expression: compiled.artifact!,
    traceId: 'trace-1',
    tenantId: 't-1',
  });
  if (!ctx.ok) return ctx;
  return engine.evaluateSync(compiled.artifact!, ctx.value);
}

function diagCodes(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' | 'async-read' = 'transform') {
  return compileWith(source, profile).compiled.diagnostics.map(d => d.code);
}

/** 断言求值成功并取回值（失败时把错误码带进断言消息）。 */
function val(source: string, profile: 'pure-sync' | 'transform' | 'condition' | 'template' | 'async-read' = 'transform'): ExpressionValue {
  const r = run(source, profile);
  if (!r.ok) assert.fail(`${source} → ${r.error.code}: ${r.error.message}`);
  return r.value;
}

// ---------- 词法与语法 ----------

test('词法：const 是保留字，= 与 ; 是标点；const 不能作标识符', () => {
  const lexed = lex('const x = 1; x', {
    maxSourceLength: 1000, maxTokenCount: 100, maxStringLength: 100, maxTemplateSlots: 10, maxDepth: 20,
  } as never);
  assert.equal(lexed.diagnostics.length, 0);
  assert.deepEqual(lexed.tokens.map(t => t.raw), ['const', 'x', '=', '1', ';', 'x', '']);
  // const 是保留字：不可作参数名（表达式位先被识别为声明前缀，缺绑定名即报错）
  assert.ok(diagCodes('map(page.rows, const => const)').includes('PARSE_EXPECTED_TOKEN'));
  // 与 const 组合的非法写法
  assert.ok(diagCodes('const = 1; 2').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('const x 1; x').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('const x = 1').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('const x = ; 1').includes('PARSE_UNEXPECTED_TOKEN'));
});

test('解析形态：const 右结合为 Let(name, value, body)，value 侧绑定不可见（禁止自引用）', () => {
  const engine = makeEngine();
  const parsed = engine.parse('const a = 1; const b = 2; a + b');
  assert.equal(parsed.diagnostics.length, 0);
  const root = parsed.ast as Extract<ExpressionNode, { kind: 'Let' }>;
  assert.equal(root.kind, 'Let');
  assert.equal(root.name, 'a');
  assert.equal(root.value.kind, 'Literal');
  assert.equal(root.body.kind, 'Let');
  assert.equal((root.body as Extract<ExpressionNode, { kind: 'Let' }>).name, 'b');
  // 自引用在值侧不可见 → 未解析标识符
  assert.deepEqual(diagCodes('const x = x; 1'), ['SEM_UNKNOWN_IDENTIFIER']);
  // 续体里可见
  const ok = run('const x = 1; x + 2');
  assert.equal(ok.ok && ok.value, 3);
});

test('AST 契约：NodeKind 含 Let（1.3.0 起共 20 种），childrenOf 序为 [value, body]', () => {
  assert.equal(ALL_NODE_KINDS.length, 20);
  assert.ok((ALL_NODE_KINDS as readonly string[]).includes('Let'));
  const engine = makeEngine();
  const parsed = engine.parse('const x = 1; x + 1');
  const root = parsed.ast as Extract<ExpressionNode, { kind: 'Let' }>;
  const children = childrenOf(root);
  assert.equal(children.length, 2);
  assert.equal(children[0], root.value);
  assert.equal(children[1], root.body);
});

// ---------- 求值与作用域 ----------

test('const 求值：单次绑定、链式声明、值来自上下文读取', () => {
  const a = run('const x = page.price * page.quantity; x + 1');
  assert.equal(a.ok && a.value, 31);
  const chain = run('const a = 1; const b = a + 1; const c = b * 2; c');
  assert.equal(chain.ok && chain.value, 4);
  const nested = run('const x = 1; const y = (const z = 2; z + x); y');
  assert.equal(nested.ok && nested.value, 3);
});

test('const 携带读取来源：绑定后继续走授权/依赖路径', () => {
  const { compiled } = compileWith('const u = page.user; u.name');
  assert.equal(compiled.success, true);
  if (compiled.success && compiled.artifact) {
    assert.ok(compiled.artifact.dependencies.length > 0);
    assert.ok(compiled.artifact.dependencies.every(d => d.namespace === 'page'));
  }
  const r = run('const u = page.user; u.name');
  assert.equal(r.ok && r.value, 'Tom');
});

test('const 绑定遮蔽规则：命名空间 / 外层绑定 / caseFold 冲突均报 SEM_AMBIGUOUS_BINDING', () => {
  assert.deepEqual(diagCodes('const page = 1; page + 1'), ['SEM_AMBIGUOUS_BINDING']);
  assert.deepEqual(diagCodes('const x = 1; const x = 2; x'), ['SEM_AMBIGUOUS_BINDING']);
  assert.deepEqual(diagCodes('const x = 1; const X = 2; X'), ['SEM_AMBIGUOUS_BINDING']);
  assert.deepEqual(diagCodes('map(page.rows, r => const r = 1; r)'), ['SEM_AMBIGUOUS_BINDING']);
  // 与注册函数同名不算遮蔽（局部绑定优先于注册函数，与运行期 lookup 同序）
  const shadow = run('const trim = x => x; trim(" a ")');
  assert.equal(shadow.ok && shadow.value, ' a ');
  // 遮蔽同名函数后调用的是绑定值
  const shadow2 = run('const length = x => 42; length("abc")');
  assert.equal(shadow2.ok && shadow2.value, 42);
});

test('const 写在 lambda 体内：作用域按层嵌套，外层 const 对内层箭头可见', () => {
  const inner = run('map(page.rows, r => const n = r.age; n * 2)');
  assert.equal(inner.ok && JSON.stringify(inner.value), JSON.stringify([34, 40, 60]));
  const outer = run('const k = 10; map(page.rows, r => r.age + k)');
  assert.equal(outer.ok && JSON.stringify(outer.value), JSON.stringify([27, 30, 40]));
});

// ---------- 函数值 ----------

test('函数值：绑定后调用、立即调用、返回函数、高阶传参', () => {
  assert.equal(val('const f = x => x * 2; f(3)'), 6);
  assert.equal(val('(x => x + 1)(2)'), 3);
  assert.equal(val('const add = (a, b) => a + b; add(1, 2)'), 3);
  assert.equal(val('const f = x => y => x + y; f(1)(2)'), 3);
  assert.equal(val('const f = x => x + 1; const g = y => f(y) * 2; g(3)'), 8);
  const higher = run('const nameOf = r => r.name; map(page.rows, nameOf)');
  assert.equal(higher.ok && JSON.stringify(higher.value), JSON.stringify(['a', 'b', 'c']));
  const counted = run('const adult = r => r.age >= 18; countIf(page.rows, adult)');
  assert.equal(counted.ok && counted.value, 2);
  // 箭头作为实参传给函数值（函数传函数）
  const passed = run('const apply = (f, v) => f(v); apply(x => x * 3, 4)');
  assert.equal(passed.ok && passed.value, 12);
});

test('函数值绑定可重命名、可放进数组/对象、可做相等比较（同一句柄）', () => {
  assert.equal(val('const f = x => x + 1; const g = f; g(1)'), 2);
  assert.equal(val('const f = x => x; [f, f].length'), 2);
  assert.equal(val('const f = x => x; f == f'), true);
  assert.equal(val('const f = x => x; f == (x => x)'), false);
});

test('函数值调用的运行期拒绝：元数不符 INVALID_ARGUMENT、非函数值调用 UNSPECIFIED_SEMANTICS', () => {
  const fewer = run('const f = x => x + 1; f()');
  assert.equal(fewer.ok, false);
  if (!fewer.ok) assert.equal(fewer.error.code, 'INVALID_ARGUMENT');
  const more = run('const f = x => x + 1; f(1, 2)');
  assert.equal(more.ok, false);
  if (!more.ok) assert.equal(more.error.code, 'INVALID_ARGUMENT');
  // 返回非函数再调用
  const notFn = run('const f = x => x; f(1)(2)');
  assert.equal(notFn.ok, false);
  if (!notFn.ok) assert.equal(notFn.error.code, 'UNSPECIFIED_SEMANTICS');
  // 动态值不是函数（unknown 类型放行编译期，运行期判定）
  const dynamic = run('const x = page.user; x(1)');
  assert.equal(dynamic.ok, false);
  if (!dynamic.ok) assert.equal(dynamic.error.code, 'UNSPECIFIED_SEMANTICS');
});

test('静态可定的不可调用值在编译期报 TYPE_MISMATCH', () => {
  assert.deepEqual(diagCodes('const x = 1; x(2)'), ['TYPE_MISMATCH']);
  assert.deepEqual(diagCodes('const x = "a"; x(2)'), ['TYPE_MISMATCH']);
});

test('函数值未开放的成员访问：静态诊断与运行期留白 route=access', () => {
  // 1.3.0 起只开放属性协议 length/name；其余键静态可定时即报 UNSPECIFIED_SEMANTICS
  assert.deepEqual(diagCodes('const f = x => x + 1; f.nodeId'), ['UNSPECIFIED_SEMANTICS']);
  // 动态路径（经数组下标取回函数值）绕过静态判定，运行期同样按留白规则拒绝
  const r = run('const arr = [x => x + 1]; arr[0].nodeId');
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal((r.error.details as Record<string, unknown> | undefined)?.route, 'access');
  }
  // 可选链在非空函数值上同样进入成员访问通道（不把函数句柄当普通对象读属性）
  const opt = run('const arr = [x => x + 1]; arr[0]?.nodeId');
  assert.equal(opt.ok, false);
  if (!opt.ok) assert.equal(opt.error.code, 'UNSPECIFIED_SEMANTICS');
});

test('函数值作为一等值可被值校验放行，且不构成原型链污染面', () => {
  const r = run('const f = x => x; { fn: f }');
  assert.equal(r.ok, true);
  if (r.ok) {
    const obj = r.value as Record<string, unknown>;
    assert.equal(typeof obj.fn, 'object');
    assert.ok(obj.fn !== null);
  }
  const inArray = run('const f = x => x; [f]');
  assert.equal(inArray.ok, true);
});

test('注册函数实参位写箭头仍报 LAMBDA_NOT_ALLOWED（冻结向量 ERR-lambda-position）', () => {
  assert.ok(diagCodes('isEmpty(x => x)').includes('LAMBDA_NOT_ALLOWED'));
  assert.ok(diagCodes('trim(x => x)').includes('LAMBDA_NOT_ALLOWED'));
});

test('纯度：函数值与 const 不引入不纯原因；lambda 体内禁 await（§6.5 规则 7）', () => {
  const { compiled } = compileWith('const f = x => x * 2; f(page.price)');
  assert.equal(compiled.success, true);
  if (compiled.success && compiled.artifact) {
    assert.equal(compiled.artifact.pure, true);
    assert.deepEqual(compiled.artifact.purityReasons, []);
  }
  assert.ok(diagCodes('const f = x => await page.user; f(1)').includes('ASYNC_NOT_ALLOWED'));
});

test('类型推导：函数值推断为 function 类型，返回 union 时保守记 unknown', () => {
  const fn = compileWith('const f = x => x; f');
  assert.equal(fn.compiled.success, true);
  if (fn.compiled.success && fn.compiled.artifact) {
    const t = fn.compiled.artifact.inferredType as Extract<TypeRef, { kind: 'function' }>;
    assert.equal(t.kind, 'function');
    assert.equal(t.params.length, 1);
    assert.equal(t.params[0].kind, 'unknown');
  }
  // `x + 1` 在形参 unknown 时体类型是 number|string 并集，函数值返回类型保守记 unknown，
  // 使 `f(1) * 2` 不被误判为静态可定的 TYPE_OPERATOR_ERROR（§1.3 留白）
  const arith = compileWith('const f = x => x + 1; f(1) * 2');
  assert.equal(arith.compiled.success, true);
  if (arith.compiled.success && arith.compiled.artifact) {
    assert.equal(arith.compiled.artifact.inferredType.kind, 'primitive');
  }
  assert.equal(val('const f = x => x + 1; f(1) * 2'), 4);
  // 体类型为 primitive 时照常带出
  const cond = compileWith('const f = x => x > 0; f(1)');
  assert.equal(cond.compiled.success, true);
  if (cond.compiled.success && cond.compiled.artifact) {
    const t = cond.compiled.artifact.inferredType as Extract<TypeRef, { kind: 'primitive' }>;
    assert.equal(t.kind, 'primitive');
    assert.equal(t.name, 'boolean');
  }
});

test('condition Profile：函数值调用结果仍受 Boolean 约束（无 truthy 兜底）', () => {
  const ok = run('const f = x => x > 0; f(1)', 'condition');
  assert.equal(ok.ok && ok.value, true);
  const bad = run('const f = x => x + 1; f(1)', 'condition');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'TYPE_MISMATCH');
});

// ---------- 产物与契约 ----------

test('产物往返：Let + 函数值的 serializeAst → loadArtifact → evaluate', () => {
  const scope = makeScope();
  const engine = makeEngine(scope);
  const compiled = engine.compile('const f = x => x * 2; f(page.n)', { profile: 'transform' });
  assert.equal(compiled.success, true);
  if (!compiled.artifact) return;
  const envelope = { ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) };
  const loaded = engine.loadArtifact(JSON.parse(JSON.stringify(envelope)));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const ctx = engine.createContext({
    profile: 'transform', grant, scope,
    expression: loaded.value, traceId: 't', tenantId: 't-1',
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(loaded.value, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, 10);
});

test('外部 AST 形状校验：Let 缺字段/空绑定名 → ARTIFACT_INVALID（kind=Let）', () => {
  const engine = makeEngine();
  const compiled = engine.compile('const f = x => x; f(1)', { profile: 'transform' });
  assert.equal(compiled.success, true);
  if (!compiled.artifact) return;
  const make = (mutate: (ast: Record<string, unknown>) => void) => {
    const ast = JSON.parse(JSON.stringify(serializeAst(compiled.artifact!.ast))) as Record<string, unknown>;
    mutate(ast);
    return engine.loadArtifact(JSON.parse(JSON.stringify({ ...compiled.artifact, ast })));
  };
  const noBody = make(a => { delete a.body; });
  assert.equal(noBody.ok, false);
  if (!noBody.ok) {
    assert.equal(noBody.error.code, 'ARTIFACT_INVALID');
    assert.equal(noBody.error.details?.kind, 'Let');
  }
  const emptyName = make(a => { a.name = ''; });
  assert.equal(emptyName.ok, false);
  if (!emptyName.ok) {
    assert.equal(emptyName.error.code, 'ARTIFACT_INVALID');
    assert.equal(emptyName.error.details?.kind, 'Let');
    assert.equal(emptyName.error.details?.field, 'name');
  }
  const badChild = make(a => { (a.value as Record<string, unknown>).kind = 'Bogus'; });
  assert.equal(badChild.ok, false);
  if (!badChild.ok) assert.equal(badChild.error.code, 'ARTIFACT_INVALID');
});
