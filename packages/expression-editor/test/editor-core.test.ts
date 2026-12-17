/**
 * 编辑器服务核心测试：装配校验、坐标换算、语法高亮、格式化、变量/函数面板、依赖分析。
 * 每条用例的判据出处写在用例名里；正负对照成对出现。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lex, PROFILE_BASELINES } from '@lowcode-expr/core';
import {
  createExpressionEditor, offsetToPosition, positionToOffset, rangeFromOffsets, groupFunctionsByCategory,
} from '@lowcode-expr/editor';
import { makeWorkspace, STANDARD_REGISTRY } from './helpers';

test('装配校验：engine 必填、profile 合法、maxCompletionItems 正整数', () => {
  const { engine } = makeWorkspace();
  assert.throws(() => createExpressionEditor(null as never), TypeError);
  assert.throws(() => createExpressionEditor({ engine: null as never }), TypeError);
  assert.throws(() => createExpressionEditor({ engine, profile: 'nope' as never }), RangeError);
  assert.throws(() => createExpressionEditor({ engine, maxCompletionItems: 0 }), RangeError);
  assert.throws(() => createExpressionEditor({ engine, maxCompletionItems: 1.5 }), RangeError);
  const editor = createExpressionEditor({ engine });
  assert.equal(editor.profile, 'pure-sync');
  assert.equal(editor.languageVersion, '1.0.0');
  assert.deepEqual([...editor.namespaces], ['page', 'form']);
  assert.throws(() => editor.functions('nope' as never), RangeError);
});

test('坐标换算：LF 计行、孤立 CR 不换行、往返互逆、区间夹取', () => {
  const src = 'page.x +\n  page.y';
  assert.deepEqual(offsetToPosition(src, 0), { line: 1, column: 1 });
  assert.deepEqual(offsetToPosition(src, 11), { line: 2, column: 3 });
  assert.equal(positionToOffset(src, 2, 3), 11);
  assert.equal(positionToOffset(src, 2, 99), src.length);
  assert.equal(positionToOffset(src, 99, 1), 9);
  assert.deepEqual(offsetToPosition('a\r\nb', 3), { line: 2, column: 1 });
  assert.deepEqual(offsetToPosition('a\rb', 2), { line: 1, column: 3 });
  const r = rangeFromOffsets(src, 15, 2);
  assert.equal(r.startOffset, 2);
  assert.equal(r.endOffset, 15);
  assert.equal(r.startLine, 1);
  assert.equal(r.startColumn, 3);
});

test('语法高亮：命名空间 / 属性 / 函数 / 字面量 / 运算符 / 字符串 / 注释 / 非法片段', () => {
  const { editor } = makeWorkspace();
  const src = "page.user.age >= 18 && trim(page.user.name) === 'x'";
  const toks = editor.highlight(src);
  const pairs = toks.map((t) => `${t.kind}:${t.text}`);
  for (const expected of [
    'namespace:page', 'property:user', 'property:age', 'number:18', 'operator:>=', 'operator:&&',
    'function:trim', 'punctuation:(', 'operator:===', "string:'x'",
  ]) {
    assert.ok(pairs.includes(expected), `missing ${expected}`);
  }
  const trimTok = toks.find((t) => t.text === 'trim')!;
  assert.equal(trimTok.range.startOffset, src.indexOf('trim'));
  assert.equal(trimTok.range.endOffset, src.indexOf('trim') + 4);
  assert.equal(trimTok.range.startLine, 1);

  const withComment = editor.highlight('page.x /* c */ + 1 // tail');
  assert.ok(withComment.some((t) => t.kind === 'comment' && t.text === '/* c */'));
  assert.ok(withComment.some((t) => t.kind === 'comment' && t.text === '// tail'));

  const bad = editor.highlight('page.x @ 1');
  assert.ok(bad.some((t) => t.kind === 'invalid' && t.text === '@'));
  assert.ok(bad.some((t) => t.kind === 'namespace' && t.text === 'page'));

  const pipe = editor.highlight('page.title |> trim');
  assert.ok(pipe.some((t) => t.kind === 'function' && t.text === 'trim'));
  assert.ok(pipe.some((t) => t.kind === 'operator' && t.text === '|>'));
  const opt = editor.highlight('page?.user');
  assert.ok(opt.some((t) => t.kind === 'property' && t.text === 'user'));
  const kw = editor.highlight('true && null');
  assert.ok(kw.some((t) => t.kind === 'literal' && t.text === 'true'));
  assert.ok(kw.some((t) => t.kind === 'literal' && t.text === 'null'));
  const tpl = editor.highlight('`hi ${page.title}`');
  assert.ok(tpl.some((t) => t.kind === 'template' && t.text === '`hi ${page.title}`'));
});

test('格式化：空白规范化、一元/二元区分、三元与对象冒号', () => {
  const { editor } = makeWorkspace();
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['page.user.age>=18&&page.user.enabled', 'page.user.age >= 18 && page.user.enabled'],
    ["trim( 'a' )", "trim('a')"],
    ['{a:1,b:[1,2]}', '{ a: 1, b: [1, 2] }'],
    ['cond? a:b', 'cond ? a : b'],
    ['x=>x+1', 'x => x + 1'],
    ['a|>f|>g(1)', 'a |> f |> g(1)'],
    ['-x+1', '-x + 1'],
    ['a*-b', 'a * -b'],
    ['a?.b', 'a?.b'],
    ['f(a,b)', 'f(a, b)'],
    ['{}', '{}'],
  ];
  for (const [input, expected] of cases) {
    const r = editor.format(input);
    assert.equal(r.formatted, expected, input);
    assert.equal(r.changed, input !== expected, input);
    assert.equal(r.diagnostics.some((d) => d.severity === 'error'), false, input);
  }
});

test('格式化幂等且不改 Token 序列；注释保留；解析失败原样返回', () => {
  const { editor } = makeWorkspace();
  const src = "page.user.age>=18&&trim(page.title)==='Hello' // check\n/* block */";
  const once = editor.format(src);
  const twice = editor.format(once.formatted);
  assert.equal(twice.formatted, once.formatted);
  assert.equal(twice.changed, false);
  const rawTokens = (s: string) => lex(s, PROFILE_BASELINES['pure-sync']).tokens
    .filter((t) => t.kind !== 'eof').map((t) => `${t.kind}:${t.raw}`);
  assert.deepEqual(rawTokens(once.formatted), rawTokens(src));
  assert.ok(once.formatted.includes('// check'));
  assert.ok(once.formatted.includes('/* block */'));
  assert.equal(editor.format('// lead\npage.x+1').formatted, '// lead\npage.x + 1');

  const invalid = 'page.x >=';
  const r = editor.format(invalid);
  assert.equal(r.formatted, invalid);
  assert.equal(r.changed, false);
  assert.ok(r.diagnostics.some((d) => d.severity === 'error'));
});

test('变量面板：Schema 展开、可选/只读标记、数组不展开元素', () => {
  const { editor } = makeWorkspace();
  const byPath = new Map(editor.variables().map((v) => [v.path, v]));
  assert.equal(byPath.get('page')!.depth, 0);
  assert.equal(byPath.get('page')!.hasChildren, true);
  assert.equal(byPath.get('page.user')!.depth, 1);
  assert.equal(byPath.get('page.user.age')!.type, 'number');
  assert.equal(byPath.get('page.user.email')!.type, 'string');
  assert.equal(byPath.get('page.user.email')!.optional, true);
  assert.equal(byPath.get('page.user.email')!.readonly, true);
  assert.equal(byPath.get('page.rows')!.type, '{ id: number; title: string }[]');
  assert.equal(byPath.get('page.rows')!.hasChildren, false);
  assert.equal(byPath.has('page.rows.id'), false);
  assert.equal(byPath.get('form.fieldA')!.type, 'string');
});

test('无 scope 装配：命名空间取策略白名单、Schema 视为未声明', () => {
  const { editor } = makeWorkspace({ withScope: false });
  const vars = editor.variables();
  assert.deepEqual(vars.map((v) => v.path), ['page', 'form']);
  assert.equal(vars[0].type, 'unknown');
  assert.equal(vars[0].hasChildren, false);
});

test('函数面板：Profile 过滤、签名、形参元数据与分组', () => {
  const { editor } = makeWorkspace();
  const fns = editor.functions();
  assert.equal(fns.length, STANDARD_REGISTRY.definitions.length);
  const trim = fns.find((f) => f.name === 'trim')!;
  assert.equal(trim.signature, 'trim(value: string): string');
  assert.equal(trim.category, 'string');
  assert.equal(trim.pure, true);
  assert.equal(trim.params[0].name, 'value');
  assert.equal(trim.params[0].required, true);
  const replace = fns.find((f) => f.name === 'replace')!;
  assert.equal(replace.params[2].required, true);
  assert.equal(replace.params[3].required, false);
  assert.equal(replace.params[1].patternPolicy, 'literal');
  assert.deepEqual(editor.functions('async-read'), []);
  const groups = groupFunctionsByCategory(fns);
  assert.deepEqual(groups.map((g) => g.category), ['base', 'string', 'array', 'object', 'math', 'compare']);
  assert.equal(groups[1].items.some((f) => f.name === 'trim'), true);
});

test('依赖分析：静态依赖、命名空间、推断类型、纯度与失败态', () => {
  const { editor } = makeWorkspace();
  const a = editor.analyzeDependencies("page.user.age >= 18 && trim(page.title) === 'Hello'");
  assert.equal(a.ok, true);
  assert.deepEqual(a.items.map((i) => i.pathText), ['page.user.age', 'page.title']);
  assert.equal(a.items.every((i) => i.dynamic === false), true);
  assert.deepEqual([...a.namespaces], ['page']);
  assert.equal(a.inferredType, 'boolean');
  assert.equal(a.pure, true);
  assert.ok(a.estimatedCost.steps > 0);
  assert.equal(a.diagnostics.length, 0);
  const bad = editor.analyzeDependencies('page.user.nope === 1');
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.severity === 'error'));
});
