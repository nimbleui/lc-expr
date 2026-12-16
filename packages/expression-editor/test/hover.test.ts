/**
 * 悬浮提示测试：函数文档 / 变量路径类型 / 命名空间 / 字面量 / 运算符 / 未知路径与无命中场景。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorkspace } from './helpers';

test('函数 hover：签名、说明、形参表与返回类型（光标在词内或紧贴词尾）', () => {
  const { editor } = makeWorkspace();
  const src = 'trim(page.title)';
  for (const offset of [1, 4]) {
    const info = editor.hover(src, offset);
    assert.ok(info);
    assert.equal(info!.kind, 'function');
    assert.equal(info!.title, 'trim');
    assert.equal(info!.signature, 'trim(value: string): string');
    assert.equal(info!.type, 'string');
    assert.ok(info!.description?.includes('去除首尾空白'));
    assert.ok(info!.markdown.includes('```ts'));
    assert.ok(info!.markdown.includes('trim(value: string): string'));
    assert.ok(info!.markdown.includes('`value: string`（必填）'));
    assert.ok(info!.markdown.includes('**返回**：`string`'));
    assert.equal(info!.range.startOffset, 0);
    assert.equal(info!.range.endOffset, 4);
  }
  const piped = editor.hover('page.title |> trim', 16);
  assert.equal(piped?.kind, 'function');
  assert.equal(piped?.title, 'trim');
});

test('变量路径 hover：成员链逐层解析 Schema 类型', () => {
  const { editor } = makeWorkspace();
  const src = 'page.user.age >= 18';
  const age = editor.hover(src, src.indexOf('.age') + 2);
  assert.ok(age);
  assert.equal(age!.kind, 'property');
  assert.equal(age!.title, 'page.user.age: number');
  assert.equal(age!.type, 'number');
  assert.ok(age!.markdown.includes('page.user.age'));
  assert.ok(age!.markdown.includes('Schema'));
  assert.equal(src.slice(age!.range.startOffset, age!.range.endOffset), 'age');

  const user = editor.hover(src, src.indexOf('user') + 1);
  assert.equal(user?.kind, 'property');
  assert.ok(user!.type!.startsWith('{'));
  assert.ok(user!.title.startsWith('page.user: {'));

  const ns = editor.hover(src, 1);
  assert.ok(ns);
  assert.equal(ns!.kind, 'namespace');
  assert.equal(ns!.title, 'page');
  assert.ok(ns!.type!.startsWith('{'));
  assert.equal(ns!.description, '上下文命名空间（Schema 已声明）');
  assert.ok(ns!.markdown.includes('可用变量'));
  assert.ok(ns!.markdown.includes('`user`'));
});

test('未在 Schema 声明的路径与未知函数给出明确提示', () => {
  const { editor } = makeWorkspace();
  const src = 'page.user.nope';
  const info = editor.hover(src, src.indexOf('nope') + 1);
  assert.ok(info);
  assert.equal(info!.kind, 'property');
  assert.equal(info!.type, 'unknown');
  assert.ok(info!.description?.includes('未在 Schema 中声明'));
  assert.equal(src.slice(info!.range.startOffset, info!.range.endOffset), 'nope');

  const fn = editor.hover('nope(1)', 1);
  assert.ok(fn);
  assert.equal(fn!.kind, 'function');
  assert.ok(fn!.description?.includes('UNKNOWN_FUNCTION'));
});

test('字面量 / 字符串 / 数字 / 模板 / 关键字 hover', () => {
  const { editor } = makeWorkspace();
  assert.equal(editor.hover('true', 1)?.type, 'boolean');
  assert.equal(editor.hover('true', 1)?.kind, 'literal');
  assert.equal(editor.hover('null', 1)?.type, 'null');
  assert.equal(editor.hover("'abc'", 1)?.kind, 'type');
  assert.equal(editor.hover("'abc'", 1)?.type, 'string');
  assert.equal(editor.hover('123', 1)?.type, 'number');
  assert.equal(editor.hover('`hi`', 1)?.description, '模板字符串');
  const aw = editor.hover('await f()', 1);
  assert.equal(aw?.kind, 'keyword');
  assert.ok(aw!.description?.includes('async-read'));
});

test('运算符 hover：管道、空值合并等有说明，普通标点返回 null', () => {
  const { editor } = makeWorkspace();
  const nullishSrc = 'page.amount ?? 0';
  const nullish = editor.hover(nullishSrc, nullishSrc.indexOf('??'));
  assert.equal(nullish?.kind, 'operator');
  assert.ok(nullish!.markdown.includes('空值合并'));
  const pipeSrc = 'page.title |> trim';
  const pipe = editor.hover(pipeSrc, pipeSrc.indexOf('|>'));
  assert.equal(pipe?.kind, 'operator');
  assert.ok(pipe!.markdown.includes('管道'));
  assert.deepEqual(editor.hover('trim(page.title)', 4), editor.hover('trim(page.title)', 4)); // 稳定
  assert.equal(editor.hover('page.x + 1', 7), null); // 逗号/括号等普通标点与空白不命中
  assert.equal(editor.hover('page.x /* c */ + 1', 10), null); // 注释内不命中
  assert.equal(editor.hover('', 0), null);
});
