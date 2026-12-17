/**
 * 1.3.0：let 可变绑定与赋值、块语句与 return、while 循环、throw/try/catch、递归函数、
 * 函数值属性协议（length/name）。覆盖词法/语法、AST 契约、类型推导、解释器求值、
 * 运行期拒绝与预算、产物往返与外部 AST 形状校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_NODE_KINDS, childrenOf, createExpressionEngine, lex, serializeAst, snapshotProvider,
} from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionNode, ExpressionValue, Result,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const registry = registerStandardFunctions().buildSnapshot();

const policy = {
  tenantId: 't-1',
  policyVersion: '2026-12-16.1',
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

type Profile = 'pure-sync' | 'transform' | 'condition' | 'template' | 'async-read';

function compileWith(source: string, profile: Profile = 'transform') {
  const scope = makeScope();
  const engine = makeEngine(scope);
  return { engine, scope, compiled: engine.compile(source, { profile }) };
}

function run(source: string, profile: Profile = 'transform'): Result<ExpressionValue> {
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

function diagCodes(source: string, profile: Profile = 'transform') {
  return compileWith(source, profile).compiled.diagnostics.map(d => d.code);
}

function val(source: string, profile: Profile = 'transform'): ExpressionValue {
  const r = run(source, profile);
  if (!r.ok) assert.fail(`${source} → ${r.error.code}: ${r.error.message}`);
  return r.value;
}

// ---------- 词法与语法 ----------

test('词法：let 是上下文关键字（ident），return/throw 是保留字，= 与 ; 是标点', () => {
  const lexed = lex('let x = 1; x', {
    maxSourceLength: 1000, maxTokenCount: 100, maxStringLength: 100, maxTemplateSlots: 10, maxDepth: 20,
  } as never);
  assert.equal(lexed.diagnostics.length, 0);
  assert.deepEqual(lexed.tokens.map(t => t.raw), ['let', 'x', '=', '1', ';', 'x', '']);
  const letTok = lexed.tokens.find(t => t.raw === 'let');
  assert.ok(letTok);
  assert.equal(letTok!.kind, 'ident');
  const retTok = lex('return 1', {
    maxSourceLength: 1000, maxTokenCount: 100, maxStringLength: 100, maxTemplateSlots: 10, maxDepth: 20,
  } as never).tokens.find(t => t.raw === 'return');
  assert.equal(retTok?.kind, 'keyword');
});

test('let 兼容旧标识符用法：let / while / try 不在保留字表，非关键字位置仍按普通标识符解析', () => {
  // 非声明位置：let 作为普通标识符 → 未解析标识符（不是 LEX_RESERVED_WORD）
  assert.ok(diagCodes('let + 1').includes('SEM_UNKNOWN_IDENTIFIER'));
  assert.ok(diagCodes('while + 1').includes('SEM_UNKNOWN_IDENTIFIER'));
  assert.ok(diagCodes('try + 1').includes('SEM_UNKNOWN_IDENTIFIER'));
  // 对象键 `let` 仍走对象字面量
  assert.equal(val('{ let: 1 }.let'), 1);
});

test('解析形态：顶层语句序列折叠为 Var/Seq；let 声明为 Var(name, value, body)', () => {
  const engine = makeEngine();
  const parsed = engine.parse('let x = 1; x = 2; x');
  assert.equal(parsed.diagnostics.length, 0);
  const root = parsed.ast as Extract<ExpressionNode, { kind: 'Var' }>;
  assert.equal(root.kind, 'Var');
  assert.equal(root.name, 'x');
  assert.equal(root.value.kind, 'Literal');
  assert.equal(root.body.kind, 'Seq');
  const seq = root.body as Extract<ExpressionNode, { kind: 'Seq' }>;
  assert.equal(seq.first.kind, 'Assign');
  assert.equal((seq.first as Extract<ExpressionNode, { kind: 'Assign' }>).name, 'x');
  assert.equal(seq.second.kind, 'Identifier');
});

test('AST 契约：NodeKind 共 20 种含 6 个新节点，childrenOf 序与形状表一致', () => {
  assert.equal(ALL_NODE_KINDS.length, 20);
  for (const k of ['Var', 'Assign', 'Seq', 'While', 'Try', 'Throw']) {
    assert.ok((ALL_NODE_KINDS as readonly string[]).includes(k), k);
  }
  const engine = makeEngine();
  const parsed = engine.parse('{ let x = 1; x = x + 1; return x }');
  assert.equal(parsed.diagnostics.length, 0);
  const root = parsed.ast as Extract<ExpressionNode, { kind: 'Var' }>;
  assert.equal(root.kind, 'Var');
  assert.deepEqual(childrenOf(root), [root.value, root.body]);
  const seq = root.body as Extract<ExpressionNode, { kind: 'Seq' }>;
  assert.equal(seq.kind, 'Seq');
  assert.deepEqual(childrenOf(seq), [seq.first, seq.second]);
  const assign = seq.first as Extract<ExpressionNode, { kind: 'Assign' }>;
  assert.equal(assign.kind, 'Assign');
  assert.equal(childrenOf(assign).length, 1);
  // While / Try / Throw 的子节点序
  const whileParsed = engine.parse('while (1) { }');
  const whileNode = whileParsed.ast as Extract<ExpressionNode, { kind: 'While' }>;
  assert.equal(whileNode.kind, 'While');
  assert.deepEqual(childrenOf(whileNode), [whileNode.test, whileNode.body]);
  const tryParsed = engine.parse('try { throw 1 } catch (e) { return e }');
  const tryNode = tryParsed.ast as Extract<ExpressionNode, { kind: 'Try' }>;
  assert.equal(tryNode.kind, 'Try');
  assert.deepEqual(childrenOf(tryNode), [tryNode.body, tryNode.handler]);
  const throwNode = tryNode.body as Extract<ExpressionNode, { kind: 'Throw' }>;
  assert.equal(throwNode.kind, 'Throw');
  assert.equal(childrenOf(throwNode).length, 1);
});

test('语法错误：块必须以 return/throw 收尾；return 只能在块尾；while/try 形态约束', () => {
  // 缺 return 收尾
  assert.ok(diagCodes('{ let x = 1; x }').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('try { throw 1 } catch (e) { e }').includes('PARSE_EXPECTED_TOKEN'));
  // return 只能在块的最后
  assert.ok(diagCodes('{ return 1; return 2 }').includes('PARSE_UNEXPECTED_TOKEN'));
  assert.ok(diagCodes('let i = 0; while (i < 1) { return 1 }').includes('PARSE_UNEXPECTED_TOKEN'));
  // 顶层 return 仍是保留字误用
  assert.ok(diagCodes('return 1').includes('LEX_RESERVED_WORD'));
  // while 缺条件 / 缺块
  assert.ok(diagCodes('while 1 { }').includes('PARSE_UNEXPECTED_TOKEN'));
  assert.ok(diagCodes('while (1) 2').includes('PARSE_EXPECTED_TOKEN'));
  // try 缺 catch / catch 缺绑定名
  assert.ok(diagCodes('try { throw 1 }').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('try { throw 1 } catch () { return 1 }').includes('PARSE_EXPECTED_TOKEN'));
  // 赋值目标只允许标识符
  assert.ok(diagCodes('1 = 2').includes('PARSE_UNEXPECTED_TOKEN'));
  // let 缺分号 / 缺值
  assert.ok(diagCodes('let x = 1 x').includes('PARSE_EXPECTED_TOKEN'));
  assert.ok(diagCodes('let x = ; x').includes('PARSE_UNEXPECTED_TOKEN'));
});

// ---------- let / 赋值 / 块 ----------

test('let 绑定与重赋值：顶层语句序列、嵌套块、闭包捕获同一绑定', () => {
  assert.equal(val('let x = 1; x = x + 1; x'), 2);
  assert.equal(val('let x = 1; let y = 2; x + y'), 3);
  assert.equal(val('let x = 1; let y = 2; x = y = 5; x + y'), 10);
  assert.equal(val('{ let x = 1; x = x + 2; return x }'), 3);
  assert.equal(val('let x = 1; { x = 5; return x }'), 5);
  // 闭包捕获同一张绑定表：外层重赋值对已创建的闭包可见
  assert.equal(val('let x = 1; const f = () => x; x = 2; f()'), 2);
  // 嵌套块同名遮蔽仍报 SEM_AMBIGUOUS_BINDING
  assert.deepEqual(diagCodes('let x = 1; { let x = 2; return x }'), ['SEM_AMBIGUOUS_BINDING']);
  // let 绑定来自上下文读取并携带 origin
  assert.equal(val('let p = page.price; p + 1'), 11);
});

test('赋值静态检查：不可变绑定报 UNSPECIFIED_SEMANTICS，类型不符报 TYPE_MISMATCH', () => {
  assert.deepEqual(diagCodes('const x = 1; x = 2; x'), ['UNSPECIFIED_SEMANTICS']);
  const r = run('const x = 1; x = 2; x');
  assert.equal(r.ok, false);
  // 形参与 catch 绑定同样不可变
  assert.deepEqual(diagCodes('const f = x => { x = 2; return x }; f(1)'), ['UNSPECIFIED_SEMANTICS']);
  assert.deepEqual(diagCodes('try { throw 1 } catch (e) { e = 2; return e }'), ['UNSPECIFIED_SEMANTICS']);
  // 类型不符：静态可定且不兼容
  assert.deepEqual(diagCodes('let x = 1; x = "a"; x'), ['TYPE_MISMATCH']);
  // 初值为 null/undefined 时绑定类型记 unknown，后续赋值不误报
  assert.equal(val('let x = null; x = 1; x'), 1);
  // 未解析赋值目标沿用未知名判定
  assert.ok(diagCodes('x = 1').includes('SEM_UNKNOWN_IDENTIFIER'));
});

// ---------- while ----------

test('while 循环：真值判定、嵌套循环、结果恒 undefined、步数预算约束', () => {
  assert.equal(val('let s = 0; let i = 0; while (i < 5) { s = s + i; i = i + 1 }; s'), 10);
  assert.equal(val('let i = 0; let s = 0; while (i < 3) { let j = 0; while (j < 2) { s = s + 1; j = j + 1 }; i = i + 1 }; s'), 6);
  const w = run('let i = 0; while (i < 3) { i = i + 1 }; i');
  assert.equal(w.ok && w.value, 3);
  // while 表达式本身的值是 undefined
  const direct = run('let i = 0; while (i < 1) { i = i + 1 }');
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.value, undefined);
  // 空循环体合法（parseBlock(false) 折叠为 undefined）
  assert.equal(val('let i = 0; while (i < 3) { i = i + 1 }'), undefined);
  // 无限循环由预算拦截为 EXECUTION_LIMIT
  const inf = run('let n = 0; while (true) { n = n + 1 }');
  assert.equal(inf.ok, false);
  if (!inf.ok) assert.equal(inf.error.code, 'EXECUTION_LIMIT');
});

// ---------- throw / try / catch ----------

test('try/catch：捕获表达式级 throw，catch 绑定为被抛值；未捕获 throw 收口为 RUNTIME_ERROR', () => {
  assert.equal(val('try { throw 1 + 1 } catch (e) { return e + 10 }'), 12);
  assert.equal(val('try { throw "boom" } catch (e) { return e }'), 'boom');
  assert.equal(val('try { const y = 1; return y } catch (e) { return 0 }'), 1);
  // 嵌套 try：内层未捕获的 throw 由外层捕获（块内以 return 承接 try 表达式的结果）
  assert.equal(val('try { return try { throw 7 } catch (e) { return e * 2 } } catch (e) { return 0 }'), 14);
  assert.equal(val('try { return try { throw 7 } catch (e) { throw e + 1 } } catch (e) { return e }'), 8);
});

test('未捕获 throw：驱动收口为 RUNTIME_ERROR，details 只记被抛值的类型标签', () => {
  const r = run('throw 42');
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'RUNTIME_ERROR');
    assert.equal(r.error.phase, 'execute');
    assert.equal((r.error.details as Record<string, unknown> | undefined)?.thrownType, 'number');
  }
  const s = run('try { throw "x" } catch (e) { throw e }');
  assert.equal(s.ok, false);
  if (!s.ok) {
    assert.equal(s.error.code, 'RUNTIME_ERROR');
    assert.equal((s.error.details as Record<string, unknown> | undefined)?.thrownType, 'string');
  }
  // 循环体内未捕获 throw 同样冒泡到收口
  const inLoop = run('let i = 0; while (i < 3) { i = i + 1; throw i }');
  assert.equal(inLoop.ok, false);
  if (!inLoop.ok) assert.equal(inLoop.error.code, 'RUNTIME_ERROR');
});

test('catch 不吞引擎自身拒绝：预算超限与参数错误照常以原码上抛', () => {
  // 循环体耗尽步数预算抛 EXECUTION_LIMIT（ExpressionError），不是 DSL throw，catch 不得吞掉
  const r = run('try { let i = 0; while (true) { i = i + 1 }; return 1 } catch (e) { return 0 }');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'EXECUTION_LIMIT');
  // 参数拒绝（INVALID_ARGUMENT）同样不被 catch 吞掉
  const bad = run('try { return toString({ a: 1 }) } catch (e) { return 1 }');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'INVALID_ARGUMENT');
});

// ---------- 递归 ----------

test('递归函数：const/let 声明箭头值可自引用；普通值自引用仍报未解析标识符', () => {
  assert.equal(val('const f = x => x <= 1 ? 1 : x * f(x - 1); f(5)'), 120);
  assert.equal(val('let fib = n => n <= 1 ? n : fib(n - 1) + fib(n - 2); fib(7)'), 13);
  // 普通值（非箭头）自引用仍不可见
  assert.deepEqual(diagCodes('const x = x + 1; x'), ['SEM_UNKNOWN_IDENTIFIER']);
  assert.deepEqual(diagCodes('let x = x + 1; x'), ['SEM_UNKNOWN_IDENTIFIER']);
  // 递归函数体内仍受步数/深度预算约束（无限递归由深度或步数预算拦截）
  const deep = run('const f = x => f(x + 1); f(0)');
  assert.equal(deep.ok, false);
  if (!deep.ok) assert.ok(['EXECUTION_LIMIT', 'TIMEOUT'].includes(deep.error.code));
});

// ---------- 函数值属性协议 ----------

test('函数值属性协议：length 为形参个数、name 为绑定名；其余键按留白拒绝', () => {
  assert.equal(val('const f = (a, b) => a + b; f.length'), 2);
  assert.equal(val('const f = (a, b) => a + b; f.name'), 'f');
  assert.equal(val('const f = () => 1; f.length'), 0);
  // 别名绑定时保留首个名字
  assert.equal(val('const f = x => x; const g = f; g.name'), 'f');
  // 匿名立即调用：name 为空串
  assert.equal(val('(x => x).name'), '');
  assert.equal(val('(x => x).length'), 1);
  // 赋值到标识符也写入显示名（已具名则保留）
  assert.equal(val('let f = x => x; f = y => y + 1; f.name'), 'f');
  // 静态可定的非协议属性 → UNSPECIFIED_SEMANTICS(route=access)
  assert.deepEqual(diagCodes('const f = x => x; f.age'), ['UNSPECIFIED_SEMANTICS']);
  // 动态路径运行期拒绝 route=access
  const dyn = run('const arr = [x => x]; arr[0].age');
  assert.equal(dyn.ok, false);
  if (!dyn.ok) {
    assert.equal(dyn.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal((dyn.error.details as Record<string, unknown> | undefined)?.route, 'access');
  }
  // 危险键仍优先报 UNSAFE_PROPERTY
  assert.ok(diagCodes('const f = x => x; f.__proto__').includes('UNSAFE_PROPERTY'));
});

// ---------- 产物与契约 ----------

test('产物往返：新节点 serializeAst → loadArtifact → evaluate', () => {
  const scope = makeScope();
  const engine = makeEngine(scope);
  const compiled = engine.compile('{ let x = 1; x = x + 1; return x * page.n }', { profile: 'transform' });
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

test('外部 AST 形状校验：Var 缺字段/空绑定名、Assign 非法字段 → ARTIFACT_INVALID', () => {
  const engine = makeEngine();
  const compiled = engine.compile('let x = 1; x = 2; x', { profile: 'transform' });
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
    assert.equal(noBody.error.details?.kind, 'Var');
  }
  const emptyName = make(a => { a.name = ''; });
  assert.equal(emptyName.ok, false);
  if (!emptyName.ok) {
    assert.equal(emptyName.error.code, 'ARTIFACT_INVALID');
    assert.equal(emptyName.error.details?.kind, 'Var');
    assert.equal(emptyName.error.details?.field, 'name');
  }
  const badSeq = make(a => {
    delete (a.body as Record<string, unknown>).first;
  });
  assert.equal(badSeq.ok, false);
  if (!badSeq.ok) {
    assert.equal(badSeq.error.code, 'ARTIFACT_INVALID');
    // 子层错误逐层改写为父节点字段（与 parseNode 的既有归因口径一致）
    assert.equal(badSeq.error.details?.kind, 'Var');
    assert.equal(badSeq.error.details?.field, 'body');
  }
});
