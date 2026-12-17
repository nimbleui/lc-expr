/**
 * 契约级测试：§4.4.3 计数、附录 A.8 求值序、附录 A.5/A.6 可选链短路、附录 D.4 摘要 UTF-8 口径、
 * §13.2 规则 9 span 归属、
 * §7.5 容器语义、§7.3.1 模式三码、§5.3 装配拒绝、§4.5.3 纯度、§5.4 一致性、§10.2 异步、
 * §7.2.3 危险键三名 × 编译/运行双通道与 realm 非污染。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createExpressionEngine, snapshotProvider, lazyProvider, createRegistryBuilder,
  parse, lex, childrenOf, countNodes, astDepth, preorder, serializeAst, parseNode,
  sha256Hex, utf8ByteLength, canonicalSerialize, numberToString, EngineConfigError, createBudget, PROFILE_BASELINES,
  resolveFunction, isDangerousKey, normalizeKeyName,
} from '@lowcode-expr/core';
import type { CapabilityGrant, ExpressionProfile, FunctionDefinition, ScopeProvider } from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';

const baseRegistry = registerStandardFunctions().buildSnapshot();

function policyWith(functions: string[], props: { namespace: string; pathPattern: string }[]) {
  return {
    tenantId: 't-1', policyVersion: 'v1', userId: 'u', permissions: [],
    allowedNamespaces: ['page', 'form', 'env'],
    allowedFunctions: functions,
    allowedProperties: props.map(p => ({ ...p, access: 'read' as const })),
    maxExecutionTime: 500,
  };
}

function grantWith(profile: ExpressionProfile, functions: string[], props: { namespace: string; pathPattern: string }[]): CapabilityGrant {
  return {
    subjectId: 's', tenantId: 't-1', profile,
    namespaces: ['page', 'form', 'env'], functions, capabilities: [],
    propertyRules: props.map(p => ({ ...p, access: 'read' as const })),
    policyVersion: 'v1',
  };
}

const ALL_FNS = baseRegistry.definitions.map(d => d.name);
const OPEN_PROPS = [{ namespace: 'page', pathPattern: '**' }];

function setup(source: string, opts?: {
  profile?: ExpressionProfile;
  data?: Record<string, unknown>;
  extraFns?: FunctionDefinition[];
  props?: { namespace: string; pathPattern: string }[];
  scope?: ScopeProvider;
  limits?: Record<string, number>;
}) {
  const profile = opts?.profile ?? 'transform';
  const props = opts?.props ?? OPEN_PROPS;
  let builder = registerStandardFunctions();
  for (const f of opts?.extraFns ?? []) {
    const r = builder.register(f);
    assert.equal(r.ok, true, r.ok ? '' : r.error.code);
  }
  const registry = builder.buildSnapshot();
  const fns = [...ALL_FNS, ...(opts?.extraFns ?? []).map(f => f.name)];
  const policy = policyWith(fns, props);
  const scope = opts?.scope ?? snapshotProvider({ values: { page: opts?.data ?? {}, form: {}, env: {} }, versions: { page: 1, form: 1, env: 1 } });
  const engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope, limits: opts?.limits });
  const compiled = engine.compile(source, { profile });
  return { engine, compiled, scope, registry, policy, grant: grantWith(profile, fns, props), profile };
}

function evalOk(source: string, opts?: Parameters<typeof setup>[1]) {
  const { engine, compiled, scope, grant, profile } = setup(source, opts);
  assert.equal(compiled.success, true, compiled.diagnostics.map(d => d.code + ':' + d.message).join(';'));
  if (!compiled.artifact) throw new Error('no artifact');
  const ctx = engine.createContext({ profile, grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  const r = engine.evaluateSync(compiled.artifact, ctx.value);
  return { r, ctx: ctx.value, artifact: compiled.artifact, engine };
}

// ---------- §4.4.3 计数与 childrenOf（T2-AST-03） ----------

test('计数样例：page.user.age=3 / {[k]:1}=3 / `${a}${b}`=3 / a|>f(x)|>g=7', () => {
  const limits = { maxTokenCount: 1024, maxStringLength: 100000, maxTemplateSlots: 16, maxDepth: 48 };
  const cases: [string, number][] = [
    ['page.user.age', 3],
    ['{ [k]: 1 }', 3],
    ['`${a}${b}`', 3],
    ['a |> f(x) |> g', 7],
    ['a |> f |> g', 6],
    ['v |> f(x)', 5],
  ];
  for (const [src, n] of cases) {
    const out = lex(src, limits);
    const p = parse(src, out.tokens, limits, 'transform', (() => { let i = 0; return () => `n${++i}`; })());
    assert.equal(p.ast !== null, true, src);
    assert.equal(countNodes(p.ast!), n, src);
  }
});

test('childrenOf 序列不含结构记录；Conditional 三支都在；Pipe 输入只出现一次', () => {
  const limits = { maxTokenCount: 1024, maxStringLength: 100000, maxTemplateSlots: 16, maxDepth: 48 };
  const src = 'c ? f(a) : g(b)';
  const out = lex(src, limits);
  const p = parse(src, out.tokens, limits, 'transform', (() => { let i = 0; return () => `n${++i}`; })());
  const all = preorder(p.ast!);
  assert.equal(all.length, countNodes(p.ast!));
  for (const n of all) {
    assert.ok(!('computed' in n && 'key' in n), 'ObjectPropertyNode 不得进序列');
    assert.notEqual((n as { kind: string }).kind, 'StaticKey');
  }
  const pipeSrc = 'a |> f |> g';
  const po = parse(pipeSrc, lex(pipeSrc, limits).tokens, limits, 'transform', (() => { let i = 0; return () => `n${++i}`; })());
  const pipe = po.ast!;
  assert.equal(pipe.kind, 'Pipe');
  if (pipe.kind === 'Pipe') {
    assert.equal(pipe.stages.length, 2);
    const ids = preorder(pipe).map(n => n.id);
    assert.equal(new Set(ids).size, ids.length, '输入节点不得被两条路径引用');
  }
});

// ---------- 附录 A.8 求值序（T2-ORDER-03） ----------

test('调用序列逐元素等于源码序；短路/未命中支零记录', () => {
  const calls: string[] = [];
  const mk = (name: string): FunctionDefinition => ({
    name, version: '1.0.0', description: 'stub', category: 'test',
    params: [
      { name: 'x', type: { kind: 'any' }, required: true },
      { name: 'y', type: { kind: 'any' }, required: false },
    ],
    returns: { kind: 'primitive', name: 'number' },
    pure: true, async: false, trust: 'builtin',
    allowedProfiles: ['transform', 'pure-sync', 'condition', 'template', 'validator'],
    requiredCapabilities: [], cost: 1,
    execute: ([x]) => { calls.push(name); return typeof x === 'number' ? x : 1; },
  });
  const extraFns = ['f', 'g', 'h', 'k1', 'k2', 'v1', 'v2'].map(mk);
  const { r } = evalOk('f(1) + g(2)', { extraFns });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['f', 'g']);

  calls.length = 0;
  evalOk('f(g(1), h(2))', { extraFns });
  assert.deepEqual(calls, ['g', 'h', 'f']);

  calls.length = 0;
  evalOk('false ? f(1) : g(2)', { extraFns });
  assert.deepEqual(calls, ['g']);

  calls.length = 0;
  evalOk('false && f(1)', { extraFns });
  assert.deepEqual(calls, []);

  calls.length = 0;
  evalOk('true || f(1)', { extraFns });
  assert.deepEqual(calls, []);
});

test('短路侧不记录依赖、不触发 Capability（T2-EXEC-05）', () => {
  const { r, ctx } = evalOk('false && page.secret', {
    data: { secret: 1 },
    props: [{ namespace: 'page', pathPattern: 'other' }],
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, false);
  assert.equal(ctx.tracker.getDependencies().length, 0);
});

// ---------- §13.2 规则 9 span 归属（T2-SPAN-01 关键码） ----------

test('DIVISION_BY_ZERO 报右操作数；UNKNOWN_FUNCTION 报 callee；PIPE_STAGE_INVALID 报首个非法阶段', () => {
  const { compiled } = setup('1 / 0');
  const d = compiled.diagnostics.find(x => x.code === 'DIVISION_BY_ZERO')!;
  assert.equal(d.span!.start.offset, 4); // '0' 的位置
  assert.equal(d.span!.end.offset, 5);

  const s2 = setup('nope(123)');
  const d2 = s2.compiled.diagnostics.find(x => x.code === 'UNKNOWN_FUNCTION')!;
  assert.equal(d2.span!.start.offset, 0);
  assert.equal(d2.span!.end.offset, 4); // callee 'nope'，不含实参

  const s3 = setup('1 |> 2 |> 3');
  const d3 = s3.compiled.diagnostics.find(x => x.code === 'PIPE_STAGE_INVALID')!;
  assert.equal(d3.span!.start.offset, 5); // 首个非法阶段 '2'
});

test('UNSAFE_PROPERTY 报违规键段而非整条成员链', () => {
  const { compiled } = setup('page.o.__proto__.x', { data: { o: {} } });
  const d = compiled.diagnostics.find(x => x.code === 'UNSAFE_PROPERTY')!;
  const src = 'page.o.__proto__.x';
  assert.equal(src.slice(d.span!.start.offset, d.span!.end.offset), '__proto__');
});

// ---------- §7.2.3 危险键三名 × 编译期/运行期双通道（T2-PROTO-01/02/06） ----------

/**
 * 冻结的危险键名单，与 security/safeKey.ts 的 DANGEROUS 集合同形。
 * 刻意在测试侧重写字面量而不是从实现里导出集合：导出即"用被测对象给断言背书"，
 * 删掉实现里的 'constructor' 或 'prototype' 时测试会跟着变空，G.5 要求的安全分支变异体就会存活。
 */
const DANGEROUS_NAMES = ['__proto__', 'prototype', 'constructor'] as const;

/** 与危险键仅差一两个字符、语义无关的近邻键名，作正对照：命中判据必须是"归一后等值"而非"含危险子串"。 */
const BENIGN_NEAR_KEYS = ['constructorX', 'prototypeName', 'toConstructor', '__proto', 'proto', 'constructor_', 'toString', 'hasOwnProperty'];

test('isDangerousKey 对三名 × 原形/大写/零宽/拆分重拼全命中，近邻键名判安全（谓词变异锚）', () => {
  for (const name of DANGEROUS_NAMES) {
    assert.equal(isDangerousKey(name), true, `${name} 原形必须在集合内`);
    // 大小写腿：去掉 normalizeKeyName 末位 toLowerCase()，本行翻红
    assert.equal(isDangerousKey(name.toUpperCase()), true, `${name} 大写必须同样拒绝（§7.2.3 规则 2 末句）`);
    // 零宽腿：去掉 normalizeKeyName 里剥离 U+200B/200C/200D/FEFF 的那次 replace，本行翻红
    assert.equal(isDangerousKey(name.split('').join('\u200b')), true, `${name} 逐字符插零宽必须命中`);
    // 拆分重拼是运行期计算键的常见形态，归一腿不得改变 ASCII 拼接结果
    assert.equal(isDangerousKey(name.slice(0, 4) + name.slice(4)), true, `${name} 拆分重拼必须命中`);
  }
  // NFKC 腿（全角 ASCII）与同形字腿（西里尔小写 es）。
  // 只断言小写形近字符：CONFUSABLES 表内只有小写键且折叠先于 toLowerCase，
  // 大写同形字（如 U+0420）绕得过判定——该偏差已在 safeKey.ts 登记为待复核项，此处刻意不锁死。
  assert.equal(isDangerousKey('ｃｏｎstructor'), true, '全角 constructor 经 NFKC 必须命中');
  assert.equal(isDangerousKey('сonstructor'), true, '西里尔 с 形近 c 必须命中');
  // 正对照：前缀/后缀/去下划线的近邻形态一律判安全，防止误伤式实现把合法键一并拒掉
  for (const key of BENIGN_NEAR_KEYS) {
    assert.equal(isDangerousKey(key), false, `${key} 不在冻结集合内，必须判安全`);
  }
  assert.equal(isDangerousKey(''), false, '空串归一后不在集合内');
  assert.equal(isDangerousKey('\u200b'), false, '仅零宽串归一后为空串');
  // 归一输出只用于比对、不回写为对象键（取值按原文，§7.2.2）；这里锁死四步顺序的合成结果
  assert.equal(normalizeKeyName('＿＿Ｃonstructor'), '__constructor', 'NFKC 全角下划线 + 大写折叠');
});

test('危险键的静态形态在编译期即拒：恰一条 error 诊断、phase=security、span 指向键名原文', () => {
  for (const name of DANGEROUS_NAMES) {
    // 三种不经运行期的生产端形态：对象字面量标识符键、命名空间根成员、成员链中段
    for (const src of [`{ ${name}: 1 }`, `page.${name}`, `page.o.${name}.x`]) {
      const { compiled } = setup(src, { data: { o: {} } });
      const hits = compiled.diagnostics.filter(d => d.code === 'UNSAFE_PROPERTY');
      assert.equal(compiled.success, false, src);
      assert.equal(hits.length, 1, `${src} 每键至多一条诊断（§7.2.3 规则 1 判定入口唯一，不得编译期+运行期双报）`);
      assert.equal(compiled.diagnostics.filter(d => d.severity === 'error').length, 1, `${src} 不得夹带第二条 error 诊断`);
      assert.equal(hits[0].severity, 'error', src);
      // F-61 映射表：compiler → Diagnostic.phase='security'。写成 'parse'/'analyze' 即偏离契约
      assert.equal(hits[0].phase, 'security', `${src} 编译期通道必须落 security 阶段`);
      assert.equal(src.slice(hits[0].span!.start.offset, hits[0].span!.end.offset), name,
        `${src} span 归违规键段（附录 E 第 5 列 property），非整条链/整个对象字面量`);
    }
    // 大写变体同样在编译期命中，且 span 记录**原文**：回写归一值会让审计与 §18.5 取证看不到真实攻击输入
    const upper = `{ ${name.toUpperCase()}: 1 }`;
    const { compiled: cu } = setup(upper);
    assert.equal(cu.success, false, upper);
    const hu = cu.diagnostics.find(d => d.code === 'UNSAFE_PROPERTY')!;
    assert.equal(upper.slice(hu.span!.start.offset, hu.span!.end.offset), name.toUpperCase(), `${upper} span 必须是原文大写形态`);
  }
});

test('危险键的动态形态编译期放行、运行期拒绝：phase=execute 且 span 覆盖计算键表达式', () => {
  for (const name of DANGEROUS_NAMES) {
    // 计算键拆成两段字面量拼接：编译期键名不可知，只能由 assertSafeKey 在 target[key]=value 之前拦住
    const head = name.slice(0, 4);
    const tail = name.slice(4);
    const src = `{ ['${head}' + '${tail}']: 1 }`;
    const { engine, compiled, scope, grant } = setup(src, { data: { o: {} } });
    // 与静态通道互为对照：同一名字，静态键在编译期即拒，计算键必须编译通过（不得凭片段猜测而误拒）
    assert.equal(compiled.success, true, `${src} 计算键编译期不得拒绝`);
    assert.equal(compiled.diagnostics.filter(d => d.code === 'UNSAFE_PROPERTY').length, 0, `${src} 编译期不得产出危险键诊断`);
    if (!compiled.artifact) return;
    const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
    assert.equal(ctx.ok, true);
    const r = engine.evaluateSync(compiled.artifact, ctx.value);
    assert.equal(r.ok, false, `${src} 运行期必须拒绝`);
    if (!r.ok) {
      assert.equal(r.error.code, 'UNSAFE_PROPERTY', src);
      // F-61 映射表：interpreter → ExpressionError.phase='execute'（不是 'security'，公共错误契约无该阶段）
      assert.equal(r.error.phase, 'execute', `${src} 运行期通道必须落 execute 阶段`);
      assert.ok(r.error.span, `${src} UNSAFE_PROPERTY 归属 property，非 none 的码该带必带（§13.2 规则 9 第 3 级）`);
      const covered = src.slice(r.error.span!.start.offset, r.error.span!.end.offset);
      assert.ok(covered.includes(head) && covered.includes(tail), `${src} span 必须覆盖计算键表达式`);
    }
  }
});

test('危险键拒绝不得污染当前 realm 原型，成功产出的对象无原型且冻结（§7.2.3 规则 3）', () => {
  const protoSnapshot = Object.getOwnPropertyNames(Object.prototype).join('|');
  for (const src of [
    `{ ['__pro' + 'to__']: { pwn: true } }`,
    `{ ['constr' + 'uctor']: { pwn: true } }`,
    `{ ['pro' + 'totype']: { pwn: true } }`,
  ]) {
    const { engine, compiled, scope, grant } = setup(src);
    assert.equal(compiled.success, true, src);
    if (!compiled.artifact) return;
    const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
    assert.equal(ctx.ok, true);
    assert.equal(engine.evaluateSync(compiled.artifact, ctx.value).ok, false, src);
  }
  // 若闸口失守，target[key]=value 会触发 Object.prototype.__proto__ setter，
  // 污染发生在当前 realm 且随结果缓存（§8.4）扩散——以下四条是"事后取证"，与上面的拒绝断言相互独立
  assert.equal(Object.getOwnPropertyNames(Object.prototype).join('|'), protoSnapshot, 'Object.prototype 属性集不得被增删');
  assert.equal(({} as Record<string, unknown>).pwn, undefined, '字面量对象不得继承注入属性');
  assert.equal(Object.getPrototypeOf({}), Object.prototype, 'Object.prototype 本身不得被替换');
  assert.equal(({}).constructor, Object, 'Object.prototype.constructor 不得被改写');
  // 规则 3 的正面对照：合法对象结果由 Object.create(null) + defineProperty 构建并冻结
  const { r } = evalOk('{ constructorName: 1, prototypeOf: 2 }');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(Object.getPrototypeOf(r.value), null, '结果对象必须无原型');
    assert.equal(Object.isFrozen(r.value), true, '结果对象必须冻结');
  }
});

// ---------- §7.5 容器语义（T2-POLICY-05） ----------

test('只授 rows 时 lambda 元素字段第一次回调即 ACCESS_DENIED；补 rows[*].age 后通过', () => {
  const data = { rows: [{ age: 20 }] };
  const s1 = setup('page.rows |> filter(r => r.age >= 18)', {
    data, props: [{ namespace: 'page', pathPattern: 'rows' }],
  });
  assert.equal(s1.compiled.success, true);
  if (!s1.compiled.artifact) return;
  const ctx = s1.engine.createContext({ profile: 'transform', grant: s1.grant, scope: s1.scope, expression: s1.compiled.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r1 = s1.engine.evaluateSync(s1.compiled.artifact, ctx.value);
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.error.code, 'ACCESS_DENIED');
    assert.equal(r1.error.details?.path, 'rows.0.age');
  }

  const { r } = evalOk('page.rows |> filter(r => r.age >= 18)', {
    data,
    props: [{ namespace: 'page', pathPattern: 'rows' }, { namespace: 'page', pathPattern: 'rows[*].age' }],
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(JSON.stringify(r.value), JSON.stringify([{ age: 20 }]));
});

test('rows[*].age 与 rows.[*].age 逐路径同结论（F-60 两支等价）', () => {
  const data = { rows: [{ age: 20 }] };
  for (const pattern of ['rows[*].age', 'rows.[*].age']) {
    const { r } = evalOk('page.rows |> filter(r => r.age >= 18)', {
      data, props: [{ namespace: 'page', pathPattern: 'rows' }, { namespace: 'page', pathPattern: pattern }],
    });
    assert.equal(r.ok, true, pattern);
  }
});

test('折叠读取：page.user.role 只产生一次最深路径 read', () => {
  const { r, ctx } = evalOk('page.user.role', { data: { user: { role: 'admin' } } });
  assert.equal(r.ok, true);
  const deps = ctx.tracker.getDependencies();
  assert.deepEqual(deps.map(d => d.path), [['user', 'role']]);
  assert.equal(ctx.budget.snapshot().contextReads, 1);
});

// ---------- §7.3.1 模式三码（T2-PATTERN） ----------

const globFn: FunctionDefinition = {
  name: 'globMatch', version: '1.0.0', description: 'glob 匹配（* ? 线性）', category: 'test',
  params: [
    { name: 'value', type: { kind: 'primitive', name: 'string' }, required: true },
    { name: 'pattern', type: { kind: 'primitive', name: 'string' }, required: true, patternPolicy: 'glob' },
  ],
  returns: { kind: 'primitive', name: 'boolean' },
  pure: true, async: false, trust: 'builtin',
  allowedProfiles: ['transform', 'pure-sync'], requiredCapabilities: [], cost: 1,
  execute: ([v, p]) => {
    // 线性迭代 glob（只 * ?，其余字面量）
    const s = v as string, pat = p as string;
    let si = 0, pi = 0, star = -1, mark = 0;
    while (si < s.length) {
      if (pi < pat.length && (pat[pi] === '?' || pat[pi] === s[si])) { si++; pi++; }
      else if (pi < pat.length && pat[pi] === '*') { star = pi++; mark = si; }
      else if (star !== -1) { pi = star + 1; si = ++mark; }
      else return false;
    }
    while (pi < pat.length && pat[pi] === '*') pi++;
    return pi === pat.length;
  },
};

test('glob 产生式越权 → PATTERN_DENIED；规模超限 → PATTERN_TOO_COMPLEX；literal 恒通过', () => {
  for (const bad of ['a**b', '[a-z]*', 'x{2}', '(a)*', 'a\\*b', 'a+b']) {
    const { r } = evalOk(`globMatch('abc', '${bad.replace(/\\/g, '\\\\')}')`, { extraFns: [globFn] });
    assert.equal(r.ok, false, bad);
    if (!r.ok) {
      assert.equal(r.error.code, 'PATTERN_DENIED', bad);
      assert.equal(r.error.retryable, false);
      assert.equal(r.error.phase, 'security');
    }
  }
  const long = 'a'.repeat(300);
  const { r } = evalOk(`globMatch('abc', '${long}')`, { extraFns: [globFn] });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.error.code, 'PATTERN_TOO_COMPLEX');
    assert.equal(r.error.retryable, true);
  }
  // literal 反向断言：replace 的 search 含 * ? [ 必须按字面正常处理
  const lit = evalOk("replace('a*b?c[d', '*', '-')");
  assert.equal(lit.r.ok, true);
  if (lit.r.ok) assert.equal(lit.r.value, 'a-b?c[d');
  // glob 正常匹配
  const ok = evalOk("globMatch('abc', 'a*c')", { extraFns: [globFn] });
  assert.equal(ok.r.ok, true);
  if (ok.r.ok) assert.equal(ok.r.value, true);
});

test('patternPolicy 声明 regex → 注册期 REGISTRY_INVALID', () => {
  const builder = createRegistryBuilder();
  const r = builder.register({
    ...globFn, name: 'badGlob',
    params: [{ name: 'p', type: { kind: 'primitive', name: 'string' }, required: true, patternPolicy: 'regex' as 'glob' }],
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'REGISTRY_INVALID');
});

// ---------- §5.3 装配拒绝（T2-CONFIG） ----------

test('limits 放宽 → EngineConfigError(limits-relaxed)，不静默 clamp', () => {
  assert.throws(
    () => createExpressionEngine({ languageVersion: '1.0', registry: baseRegistry, policy: policyWith(ALL_FNS, OPEN_PROPS), limits: { timeoutMs: 50 } }),
    (e: unknown) => e instanceof EngineConfigError && e.reason === 'limits-relaxed' && e.field === 'timeoutMs' && e.baseline === 10 && e.requested === 50,
  );
});

test('worker 分片上限倒置 → worker-limits-inverted；缺省组合合法', () => {
  assert.throws(
    () => createExpressionEngine({ languageVersion: '1.0', registry: baseRegistry, policy: policyWith(ALL_FNS, OPEN_PROPS), maxWorkerChunkBytes: 100, maxWorkerMessageBytes: 50 }),
    (e: unknown) => e instanceof EngineConfigError && e.reason === 'worker-limits-inverted',
  );
  assert.doesNotThrow(() => createExpressionEngine({ languageVersion: '1.0', registry: baseRegistry, policy: policyWith(ALL_FNS, OPEN_PROPS) }));
});

test('policy 缺 policyVersion / tenantId → 装配拒绝', () => {
  const p = policyWith(ALL_FNS, OPEN_PROPS);
  assert.throws(
    () => createExpressionEngine({ languageVersion: '1.0', registry: baseRegistry, policy: { ...p, policyVersion: '' } }),
    (e: unknown) => e instanceof EngineConfigError && e.reason === 'policy-version-missing',
  );
  assert.throws(
    () => createExpressionEngine({ languageVersion: '1.0', registry: baseRegistry, policy: { ...p, tenantId: '' } }),
    (e: unknown) => e instanceof EngineConfigError && e.reason === 'policy-missing-tenant',
  );
});

test('createContext 缺字段 → CONTEXT_INVALID；profile 不一致 → PROFILE_MISMATCH', () => {
  const { engine, compiled, scope, grant } = setup('1');
  if (!compiled.artifact) return;
  const bad = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: '', tenantId: 't-1' });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'CONTEXT_INVALID');
  const mismatch = engine.createContext({ profile: 'condition', grant: { ...grant, profile: 'condition' }, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.code, 'PROFILE_MISMATCH');
});

// ---------- §5.4 单执行一致性 ----------

test('版本漂移 → CONTEXT_UNSTABLE；值只读一次（memo）', () => {
  let version = 1;
  let reads = 0;
  const scope = lazyProvider({
    namespaces: ['page'],
    read: (ns, path) => { reads++; return { status: 'ok', value: path.length === 1 ? 42 : 0 }; },
    version: () => version,
  });
  const { engine, compiled, grant } = setup('page.x + page.x', { scope });
  if (!compiled.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(compiled.artifact, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, 84);
  assert.equal(reads, 1, '同一 (ns,path) 值只读一次');

  // 第二次执行：version() 每次调用递增 → memo 命中复核时漂移
  let versionCalls = 0;
  const drifting = lazyProvider({
    namespaces: ['page'],
    read: () => ({ status: 'ok', value: 42 }),
    version: () => ++versionCalls,
  });
  const s2 = setup('page.x + page.x', { scope: drifting });
  if (!s2.compiled.artifact) return;
  const ctx2 = s2.engine.createContext({ profile: 'transform', grant: s2.grant, scope: drifting, expression: s2.compiled.artifact, traceId: 't2', tenantId: 't-1' });
  assert.equal(ctx2.ok, true);
  if (!ctx2.ok) return;
  const r2 = s2.engine.evaluateSync(s2.compiled.artifact, ctx2.value);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error.code, 'CONTEXT_UNSTABLE');
});

// ---------- §4.5.3 纯度（T2-PURE-01） ----------

test('pure ⟺ purityReasons 空；不纯函数/lambda/计算键/profile 各归因；重编译逐元素相等', () => {
  const impure: FunctionDefinition = {
    name: 'nowLike', version: '1.0.0', description: 'impure stub', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: false, async: false, trust: 'builtin',
    allowedProfiles: ['transform'], requiredCapabilities: [], cost: 1,
    execute: () => 1,
  };
  const pure = setup('1 + 2');
  assert.equal(pure.compiled.artifact!.pure, true);
  assert.deepEqual(pure.compiled.artifact!.purityReasons, []);

  const imp = setup('nowLike()', { extraFns: [impure] });
  assert.equal(imp.compiled.artifact!.pure, false);
  assert.deepEqual(imp.compiled.artifact!.purityReasons, ['function:nowLike']);

  const lam = setup('map(page.rows, r => nowLike())', { extraFns: [impure], data: { rows: [1] } });
  const reasons = lam.compiled.artifact!.purityReasons;
  assert.equal(reasons.some(r => r.startsWith('lambda:')), true);
  assert.equal(reasons.some(r => /^lambda:(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))*$/.test(r)), true);

  const dyn = setup('page.o[page.k]', { data: { o: { a: 1 }, k: 'a' } });
  assert.equal(dyn.compiled.artifact!.purityReasons.includes('dynamic-path'), true);

  // 重编译逐元素相等
  const again = setup('map(page.rows, r => nowLike())', { extraFns: [impure], data: { rows: [1] } });
  assert.deepEqual(again.compiled.artifact!.purityReasons, lam.compiled.artifact!.purityReasons);
});

// ---------- 产物往返与加载拒绝 ----------

test('undefined 字面量往返等价（T1-ROUND-01）；篡改 sourceHash 拒绝', () => {
  const { compiled, engine, scope, grant } = setup('undefined');
  if (!compiled.artifact) return;
  const envelope = { ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) };
  const json = JSON.parse(JSON.stringify(envelope));
  const loaded = engine.loadArtifact(json);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: loaded.value, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(loaded.value, ctx.value);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value, undefined);

  const tampered = { ...json, sourceHash: 'deadbeef' };
  const bad = engine.loadArtifact(tampered);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.code, 'ARTIFACT_INVALID');
});

test('parseNode 拒绝表外键名与缺字段（T2-AST-02）', () => {
  const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } };
  const bad1 = parseNode({ kind: 'Binary', id: 'n1', span, operator: '+', left: { kind: 'Literal', id: 'n2', span, value: { t: 'num', v: 1 } }, right: { kind: 'Literal', id: 'n3', span, value: { t: 'num', v: 2 } }, predicate: true });
  assert.equal(bad1.ok, false);
  const bad2 = parseNode({ kind: 'Pipe', id: 'n1', span, input: { kind: 'Identifier', id: 'n2', span, name: 'a' } });
  assert.equal(bad2.ok, false);
  const bad3 = parseNode({ kind: 'StaticKey', value: 'x' });
  assert.equal(bad3.ok, false);
});

// ---------- 生命周期 ----------

test('dispose 幂等；dispose 后各 API 按 §5.3 分通道返回 ENGINE_DISPOSED', () => {
  const { engine, compiled, scope, grant } = setup('1');
  engine.dispose();
  engine.dispose();
  assert.equal(engine.parse('1').diagnostics[0].code, 'ENGINE_DISPOSED');
  assert.equal(engine.compile('1', { profile: 'transform' }).diagnostics[0].phase, 'artifact');
  const loaded = engine.loadArtifact({});
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.equal(loaded.error.phase, 'execute');
  if (compiled.artifact) {
    const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
    assert.equal(ctx.ok, false);
    if (!ctx.ok) assert.equal(ctx.error.code, 'ENGINE_DISPOSED');
  }
  assert.doesNotThrow(() => engine.stats());
});

// ---------- 基础工具 ----------

test('sha256 已知答案；numberToString 边界', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(numberToString(1e21), '1e+21');
  assert.equal(numberToString(0.0000001), '1e-7');
  assert.equal(numberToString(-0), '0');
  assert.equal(numberToString(123.456), '123.456');
  assert.equal(numberToString(1e-6), '0.000001');
});

/**
 * F-86：D.4 的「UTF-8 编码」按标准口径实现，落单代理取 U+FFFD。
 * 为什么必须单独钉：旧实现走 WTF-8（落单代理按码点值直接编 3 字节），而全文只有空串与 "abc"
 * 两枚 KAT——ASCII 与合法代理对下两者与标准同值，于是缺陷在既有断言里完全隐身（实测 11 例语料
 * 有 8 例偏离标准摘要）。偏离的后果不是"算得慢"而是 §18.5 的**跨端静默不一致**：
 * 流程服务端与 Worker 握手（§7.6.1 规则 1）是独立实现，任一端用原生摘要 + 标准 UTF-8，
 * 同一 `sourceHash`/`contextFingerprint` 就会两侧不同值，§4.4.2 的复校从"一致拒绝"
 * 退化为"一边通过一边失配"，缓存键与产物绑定同时失去判定力。
 * 断言分三层：硬编码 KAT（无 Node 的端也能比）、与宿主标准实现的差分对账、端到端 sourceHash 与往返。
 */
test('F-86 摘要 UTF-8 口径：落单代理 KAT、与标准实现差分、值侧与产物绑定同源', () => {
  // 高低落单代理与结尾截断的高位代理同形（都是 `EF BF BD`），两枚连续落单同形：
  // 这四枚把"替换而非吞掉""不吞后续码元""顺序无关"三个失手点分别钉住。
  assert.equal(sha256Hex('\uD800'), '83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097');
  assert.equal(sha256Hex('\uDC00'), '83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097');
  assert.equal(sha256Hex('\uD83D'), '83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097');
  assert.equal(sha256Hex('a\uD800b'), '05087813392efc16fe8ff448920c6328e53af865df39419436659d9ffda90f7b');
  assert.equal(sha256Hex('\uD800\uD800'), '52793f8dc1d85e409f8c88be99d8b31d58f676246340150f406289e04a11151e');
  assert.equal(sha256Hex('\uDFFF\uD800'), '52793f8dc1d85e409f8c88be99d8b31d58f676246340150f406289e04a11151e');

  // 正对照（改前改后同值的形态）：ASCII 与合法 astral 绝不允许被顺手改坏，否则存量指纹全量失效。
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('\uD83D\uDE0Dx'), 'b6e666e22a4546ae9ea4ad6fa0ea0458975d26752049dca31fbb479081721690');

  // 差分对账：整段语料与宿主标准实现逐枚相等（摘要与字节数两把尺同时比）。
  const std = (s: string) => createHash('sha256').update(new TextEncoder().encode(s)).digest('hex');
  const corpus = ['', 'abc', '中文', '\uD83D\uDE0Dx', '\uD800', 'a\uD800b', '\uDC00',
    '\uD800a', '\uD800\uD800', '\uDFFF\uD800', '\uD83D', '\uD800x\uDC00', '\uDBFF\uDFFF'];
  const problems: string[] = [];
  for (const s of corpus) {
    if (sha256Hex(s) !== std(s)) problems.push(`hash ${JSON.stringify(s)}`);
    if (utf8ByteLength(s) !== new TextEncoder().encode(s).length) problems.push(`bytes ${JSON.stringify(s)}`);
  }
  assert.deepEqual(problems, [], problems.join('; '));

  // 计量未随摘要改动（D.5 与 §4.2.6 的判定必须逐例不变）：写死数字而不是"与改前相等"，
  // 因为 U+FFFD 与落单代理同为 3 字节，任何一侧变成 1/2/4 都说明字节流被改宽或改窄。
  assert.equal(utf8ByteLength('\uD800'), 3);
  assert.equal(utf8ByteLength('a\uD800b'), 5);
  assert.equal(utf8ByteLength('\uD800\uD800'), 6);
  assert.equal(utf8ByteLength('\uD83D\uDE0Dx'), 5);

  // 值侧入口同源：canonicalSerialize 的文本是 contextFingerprint（附录 D.6）的输入，
  // 它自己也是"字符串 + JSON 转义"的产物，落单代理会以 `\ud800` 转义序列出现，两种形态都要过。
  const cs = canonicalSerialize({ k: 'a\uD800b', n: [1, '\uD83D\uDE0D'] });
  assert.equal(sha256Hex(cs), std(cs));

  // 端到端：源码含裸落单代理时 sourceHash 必须等于标准摘要，且引擎自身的 §4.4.2 sourceHash
  // 复校仍判通过——只改摘要而不改往返，会表现为"产物一律 ARTIFACT_INVALID"，这层能抓到。
  const src = '"a\uD800b"';
  const { engine, compiled } = setup(src);
  assert.equal(compiled.success, true, compiled.diagnostics.map(d => d.code + ':' + d.message).join(';'));
  if (!compiled.artifact) return;
  assert.equal(compiled.artifact.sourceHash, std(src));
  const back = engine.loadArtifact(JSON.parse(JSON.stringify({ ...compiled.artifact, ast: serializeAst(compiled.artifact.ast) })));
  assert.equal(back.ok, true, back.ok ? '' : `${back.error.code} ${JSON.stringify(back.error.details ?? {})}`);
});

test('FUNCTION_VERSION_MISMATCH 经 resolveFunction 可达', () => {
  const r = resolveFunction(baseRegistry, 'trim', '9.9.9');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'FUNCTION_VERSION_MISMATCH');
});

test('步数边界 N-1/N/N+1（T2-EXEC-01）', () => {
  // '1 + 2' = 3 节点 = 3 步
  for (const [max, ok] of [[2, false], [3, true], [4, true]] as const) {
    const { r } = evalOk('1 + 2', { limits: { maxSteps: max } });
    assert.equal(r.ok, ok, `maxSteps=${max}`);
    if (!r.ok) assert.equal(r.error.code, 'EXECUTION_LIMIT');
  }
});

test('取消传播：已 abort 的 signal → CANCELLED', () => {
  const controller = new AbortController();
  controller.abort();
  const { engine, compiled, scope, grant } = setup('1 + 2');
  if (!compiled.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1', signal: controller.signal });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const r = engine.evaluateSync(compiled.artifact, ctx.value);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'CANCELLED');
});

test('预算账本单例：FunctionContext.budget 与 ctx.budget 同一实例（T2-BUDGET-02）', () => {
  let same = false;
  const probe: FunctionDefinition = {
    name: 'probeBudget', version: '1.0.0', description: 'probe', category: 'test',
    params: [], returns: { kind: 'primitive', name: 'number' },
    pure: true, async: false, trust: 'builtin',
    allowedProfiles: ['transform'], requiredCapabilities: [], cost: 1,
    execute: (_args, fnCtx) => { same = Object.is(fnCtx.budget, capturedBudget); return 1; },
  };
  let capturedBudget: unknown = null;
  const { engine, compiled, scope, grant } = setup('probeBudget()', { extraFns: [probe] });
  if (!compiled.artifact) return;
  const ctx = engine.createContext({ profile: 'transform', grant, scope, expression: compiled.artifact, traceId: 't', tenantId: 't-1' });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  capturedBudget = ctx.value.budget;
  const r = engine.evaluateSync(compiled.artifact, ctx.value);
  assert.equal(r.ok, true);
  assert.equal(same, true);
});

// ---------- 附录 A.5/A.6/A.8 可选链运行期短路（F-84） ----------

/**
 * 为什么放在契约层而不是只靠金样：
 * 金样（semantics.vectors.json 的 A5-* 五条）只锁「值/错误码」这一可见面，
 * 而 A.5 的短路同时约束三个不可见面——① §8.1 依赖集（短路后不得登记更深的路径，
 * 否则下游订阅者会在永远不可能变化的路径上空转）、② §4.2.6/§5.4 的 contextReads 次数
 * （求 property 就必须读 property，read 数是最灵敏的反作弊探针）、③ §7.5 字段级授权
 * （若短路前仍走授权检查，未授权的深层路径会先抛 ACCESS_DENIED，把「值缺失」
 * 泄漏成「该路径存在但无权」的信息泄漏面）。三者都只能在契约层断言。
 */

test('A.5 字面量基座 nullish：?. 整链短路为 undefined，普通链仍 UNSPECIFIED_SEMANTICS', () => {
  // 真值表 A.5 首条：object 为 nullish 且 optional 为真 → 不求 property、整链 undefined。
  // 这条在修复前是运行期留白（解释器注释自认「A.5 首条…在运行期未实现」），
  // 所以断言必须带上同形的非可选负对照，证明「undefined」来自短路而非普遍吞错。
  const hit = evalOk('({a:null}).a?.b');
  assert.equal(hit.r.ok, true, hit.r.ok ? '' : hit.r.error.code);
  assert.equal(hit.r.value, undefined);
  assert.equal(hit.ctx.budget.snapshot().contextReads, 0); // 基座是字面量，短路后不该有任何上下文读取

  const miss = evalOk('({}).x?.y');
  assert.equal(miss.r.ok, true);
  assert.equal(miss.r.value, undefined);

  const strict = evalOk('({a:null}).a.b');
  assert.equal(strict.r.ok, false);
  if (!strict.r.ok) {
    assert.equal(strict.r.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal(strict.r.error.phase, 'execute');
    assert.equal(strict.r.error.details?.route, 'access'); // 载体仍是 A.8 的 access 路由，未被顺手改宽
  }
});

test('A.5 上下文基座 nullish：短路为 undefined 且依赖集止于短路点', () => {
  const { r, ctx } = evalOk('page.n?.a.b', { data: { n: null } });
  assert.equal(r.ok, true, r.ok ? '' : r.error.code);
  assert.equal(r.value, undefined);
  // deps 只到 ['n']：a.b 从未被求，若实现把短路放在读取之后，这里会多出 ['n','a','b']
  assert.deepEqual(ctx.tracker.getDependencies().map(d => d.path), [['n']]);
  assert.equal(ctx.budget.snapshot().contextReads, 1);

  // 多层可选同样只走一次：A.8 的「整链短路」不是逐层各自返回 undefined。
  const deeper = evalOk('page.n?.a?.b', { data: { n: null } });
  assert.equal(deeper.r.ok, true, deeper.r.ok ? '' : deeper.r.error.code);
  assert.equal(deeper.r.value, undefined);
  assert.deepEqual(deeper.ctx.tracker.getDependencies().map(d => d.path), [['n']]);
  assert.equal(deeper.ctx.budget.snapshot().contextReads, 1);

  // 缺失（undefined）与 null 同属 nullish，A.5 不区分二者。
  const absent = evalOk('page.missing?.x', { data: {} });
  assert.equal(absent.r.ok, true, absent.r.ok ? '' : absent.r.error.code);
  assert.equal(absent.r.value, undefined);
  assert.deepEqual(absent.ctx.tracker.getDependencies().map(d => d.path), [['missing']]);
});

test('A.5 × §7.5：nullish 短路先于授权检查，未授权深层路径既不误报也不泄漏', () => {
  const narrow = [{ namespace: 'page', pathPattern: 'a' }];
  // 前缀 nullish：a.b 无权也不该被触碰 → OK undefined。若把授权检查排在短路之前，
  // 本例会变成 ACCESS_DENIED，等于用错误码告知调用方「b 是否存在」，这是信息泄漏。
  const nul = evalOk('page.a?.b', { data: { a: null }, props: narrow });
  assert.equal(nul.r.ok, true, nul.r.ok ? '' : nul.r.error.code);
  assert.equal(nul.r.value, undefined);
  assert.deepEqual(nul.ctx.tracker.getDependencies().map(d => d.path), [['a']]);

  const absent = evalOk('page.zz?.b', { data: {}, props: [{ namespace: 'page', pathPattern: 'zz' }] });
  assert.equal(absent.r.ok, true, absent.r.ok ? '' : absent.r.error.code);
  assert.equal(absent.r.value, undefined);

  // 负对照①：前缀非 nullish 时可选链无权越级——授权面不因短路放宽（§7.5 与 A.5 正交）。
  const denied = evalOk('page.a?.b', { data: { a: { b: 1 } }, props: narrow });
  assert.equal(denied.r.ok, false);
  if (!denied.r.ok) assert.equal(denied.r.error.code, 'ACCESS_DENIED');
  assert.equal(denied.ctx.budget.snapshot().contextReads, 1); // 只读到 a，b 的检查在读取处即被拒

  // 负对照②：同样的窄授权 + nullish 前缀换成普通链，必须仍是 ACCESS_DENIED，
  // 证明上一条的 OK 来自短路而非把授权放宽成 fail-open。
  const strict = evalOk('page.a.b', { data: { a: null }, props: narrow });
  assert.equal(strict.r.ok, false);
  if (!strict.r.ok) assert.equal(strict.r.error.code, 'ACCESS_DENIED');
  assert.equal(strict.ctx.budget.snapshot().contextReads, 0);
});

test('A.6 × §5.4 规则 4：可选边界拆分折叠，无边界仍单次最深读取', () => {
  // 无可选边界：维持 §5.4 规则 4 的一跳折叠（回归护栏，防止拆分逻辑外溢到普通链，
  // 否则每条 page.a.b.c 都会凭空多出中间读取与中间依赖，规模预算与依赖订阅同时失真）。
  const plain = evalOk('page.u.name', { data: { u: { name: 'T' } } });
  assert.equal(plain.r.ok, true, plain.r.ok ? '' : plain.r.error.code);
  assert.equal(plain.r.value, 'T');
  assert.deepEqual(plain.ctx.tracker.getDependencies().map(d => d.path), [['u', 'name']]);
  assert.equal(plain.ctx.budget.snapshot().contextReads, 1);

  // 有可选边界且前缀非 nullish：折叠必须在该边界断开，因为「前缀是否 nullish」
  // 本身要读一次才能判定，且 §8.1 要求把这一层存在性也登记为依赖。
  const opt = evalOk('page.u?.name', { data: { u: { name: 'T' } } });
  assert.equal(opt.r.ok, true, opt.r.ok ? '' : opt.r.error.code);
  assert.equal(opt.r.value, 'T');
  assert.deepEqual(opt.ctx.tracker.getDependencies().map(d => d.path), [['u'], ['u', 'name']]);
  assert.equal(opt.ctx.budget.snapshot().contextReads, 2);
});

test('A.5 计算键：object nullish 时连 key 表达式都不求', () => {
  // 求 key 会产生 page.k 的读取与依赖，短路若放在 key 求值之后就会污染依赖集，
  // 让下游在一个不可能生效的下标上建立订阅。
  const short = evalOk('page.m?.[page.k]', { data: { k: 'name' } });
  assert.equal(short.r.ok, true, short.r.ok ? '' : short.r.error.code);
  assert.equal(short.r.value, undefined);
  assert.deepEqual(short.ctx.tracker.getDependencies().map(d => d.path), [['m']]);
  assert.equal(short.ctx.budget.snapshot().contextReads, 1);

  // 正对照：前缀非 nullish 时 key 照常被求（3 次读取 = m、k、u[name]），
  // 证明上一条的「不求 key」是短路效果，而不是把计算键整体旁路了。
  const full = evalOk('page.u?.[page.k]', { data: { u: { name: 'T' }, k: 'name' } });
  assert.equal(full.r.ok, true, full.r.ok ? '' : full.r.error.code);
  assert.equal(full.r.value, 'T');
  assert.deepEqual(full.ctx.tracker.getDependencies().map(d => d.path), [['u'], ['k'], ['u', 'name']]);
  assert.equal(full.ctx.budget.snapshot().contextReads, 3);
});

test('A.5 × lambda 元素：r?.age 在该元素零读取，非可选形态仍逐元素读', () => {
  const data = { rows: [null, { age: 20 }] };
  const opt = evalOk('page.rows |> filter(r => r?.age)', { data });
  assert.equal(opt.r.ok, true, opt.r.ok ? '' : opt.r.error.code);
  assert.equal(JSON.stringify(opt.r.value), JSON.stringify([{ age: 20 }]));
  // 元素 0 为 null → 该次回调零读取，因此依赖里只有元素 1 的 ['rows',1,'age']。
  assert.equal(opt.ctx.budget.snapshot().contextReads, 2);
  assert.deepEqual(opt.ctx.tracker.getDependencies().map(d => d.path), [['rows'], ['rows', 1, 'age']]);

  // 对照：同样的数据换成 r.age，非可选链不在元素边界拆分折叠，因此对 nullish 元素
  // 仍会发生一次 ['rows',0,'age'] 的读取（当前实现由 readContext 把它当作缺失路径返回 undefined，
  // 而不是 A.8 期望的 UNSPECIFIED_SEMANTICS——这条与 A.5 短路无关，属另一处留白，登记在案）。
  // 本断言只锁「多一次读取 + 多一条依赖」这个差值，用来证明上一条的 2/1 来自短路而非旁路读取。
  const strict = evalOk('page.rows |> filter(r => r.age)', { data });
  assert.equal(strict.r.ok, true, strict.r.ok ? '' : strict.r.error.code);
  assert.equal(strict.ctx.budget.snapshot().contextReads, 3);
  assert.deepEqual(strict.ctx.tracker.getDependencies().map(d => d.path),
    [['rows'], ['rows', 0, 'age'], ['rows', 1, 'age']]);
});

test('A.5 本地基座（无 origin 的 lambda 元素）短路 + A.6 可选性只护紧邻一层', () => {
  // 腿②位置：绑定值没有 origin（字面量数组喂给 filter），全程零 contextReads，
  // 短路只能靠"是否报错"观测。M4 变异曾在此逃逸，因为金样与契约用例都只覆盖了
  // 上下文基座与腿④的表达式基座，本地基座的 nullish 元素从未被断过。
  const opt = evalOk('([null, {age: 20}] |> filter(r => r?.age))');
  assert.equal(opt.r.ok, true, opt.r.ok ? '' : opt.r.error.code);
  assert.equal(JSON.stringify(opt.r.value), JSON.stringify([{ age: 20 }]));
  assert.equal(opt.ctx.budget.snapshot().contextReads, 0);

  const strict = evalOk('([null, {age: 20}] |> filter(r => r.age))');
  assert.equal(strict.r.ok, false);
  if (!strict.r.ok) {
    assert.equal(strict.r.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal(strict.r.error.details?.route, 'access');
    assert.equal(strict.r.error.details?.leftType, 'null');
  }

  // A.6：`?.` 只作用于紧邻的一层，`a?.b` 拿到 1 之后的 `.c` 是普通访问，仍按 A.8 拒绝；
  // 若把短路做成"整链生效"，本例会静默变成 undefined，可选链的作用域就被写宽了。
  const tail = evalOk('({a:{b:1}}).a?.b.c');
  assert.equal(tail.r.ok, false);
  if (!tail.r.ok) assert.equal(tail.r.error.details?.leftType, 'number');

  // 非 nullish 基座不享短路：number 上的 `?.` 与 `.` 同罪（A.5 的条件是 nullish，不是"取不到"）。
  const num = evalOk('([1, 2] |> map(n => n?.x))');
  assert.equal(num.r.ok, false);
  if (!num.r.ok) {
    assert.equal(num.r.error.code, 'UNSPECIFIED_SEMANTICS');
    assert.equal(num.r.error.details?.leftType, 'number');
  }
});
