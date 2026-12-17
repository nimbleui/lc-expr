/**
 * 智能补全测试：一般位 / 成员链 / 管道阶段 / 字面量与注释内 / Profile 与条数上限 / 多行区间。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorkspace } from './helpers';

test('一般补全：命名空间 + 函数 + 字面量，命名空间排在前面', () => {
  const { editor } = makeWorkspace();
  const list = editor.complete('', 0);
  assert.equal(list.context, 'general');
  const labels = list.items.map((i) => i.label);
  assert.ok(labels.includes('page'));
  assert.ok(labels.includes('form'));
  assert.ok(labels.includes('trim'));
  assert.ok(labels.includes('true'));
  assert.equal(labels.includes('await'), false);
  assert.equal(list.items[0].kind, 'namespace');
  const page = list.items.find((i) => i.label === 'page')!;
  assert.ok(page.detail.startsWith('命名空间 · '));
  assert.ok(page.documentation?.includes('user'));
  const trim = list.items.find((i) => i.label === 'trim')!;
  assert.equal(trim.kind, 'function');
  assert.equal(trim.detail, 'trim(value: string): string');
  assert.ok(trim.documentation?.includes('去除首尾空白'));
  assert.equal(list.range.startOffset, 0);
  assert.equal(list.range.endOffset, 0);
});

test('前缀过滤与替换区间：tr → trim / try / true，pa → page', () => {
  const { editor } = makeWorkspace();
  const tr = editor.complete('tr', 2);
  assert.equal(tr.context, 'general');
  assert.deepEqual(tr.items.map((i) => i.label), ['trim', 'try', 'true']);
  assert.equal(tr.range.startOffset, 0);
  assert.equal(tr.range.endOffset, 2);
  const pa = editor.complete('pa', 2);
  assert.deepEqual(pa.items.map((i) => i.label), ['page']);
});

test('成员补全：page. 与 page.user. 沿 Schema 展开，带类型与可选/只读标记', () => {
  const { editor } = makeWorkspace();
  const top = editor.complete('page.', 5);
  assert.equal(top.context, 'member');
  assert.deepEqual(top.items.map((i) => i.label).sort(), ['amount', 'rows', 'title', 'user']);
  assert.equal(top.range.startOffset, 5);
  assert.equal(top.range.endOffset, 5);
  const amount = top.items.find((i) => i.label === 'amount')!;
  assert.equal(amount.kind, 'property');
  assert.equal(amount.detail, 'number');
  const user = top.items.find((i) => i.label === 'user')!;
  assert.ok(user.detail.startsWith('{'));
  assert.ok(user.detail.includes('age: number'));

  const nested = editor.complete('page.user.', 10);
  assert.equal(nested.context, 'member');
  assert.deepEqual(nested.items.map((i) => i.label).sort(), ['age', 'email', 'enabled', 'name']);
  const email = nested.items.find((i) => i.label === 'email')!;
  assert.equal(email.detail, 'string（可选）（只读）');
  assert.equal(email.documentation, 'page.user.email: string');
});

test('成员补全：前缀过滤、可选链、未知根与数组路径', () => {
  const { editor } = makeWorkspace();
  const partial = editor.complete('page.user.a', 11);
  assert.equal(partial.context, 'member');
  assert.deepEqual(partial.items.map((i) => i.label), ['age']);
  assert.equal(partial.range.startOffset, 10);
  assert.equal(partial.range.endOffset, 11);

  const opt = editor.complete('page?.user.', 11);
  assert.deepEqual(opt.items.map((i) => i.label).sort(), ['age', 'email', 'enabled', 'name']);

  const unknown = editor.complete('other.', 6);
  assert.equal(unknown.context, 'member');
  assert.equal(unknown.items.length, 0);

  const array = editor.complete('page.rows.', 10);
  assert.equal(array.context, 'member');
  assert.equal(array.items.length, 0);
});

test('管道阶段补全：只给函数，不给命名空间/字面量', () => {
  const { editor } = makeWorkspace();
  const src = 'page.title |> ';
  const all = editor.complete(src, src.length);
  assert.equal(all.context, 'pipe');
  assert.ok(all.items.length > 0);
  assert.equal(all.items.every((i) => i.kind === 'function'), true);
  const partialSrc = 'page.title |> tr';
  const partial = editor.complete(partialSrc, partialSrc.length);
  assert.equal(partial.context, 'pipe');
  assert.deepEqual(partial.items.map((i) => i.label), ['trim']);
});

test('字符串 / 注释 / 数字内不补全（none）', () => {
  const { editor } = makeWorkspace();
  assert.equal(editor.complete("'abc'", 2).context, 'none');
  assert.equal(editor.complete("'abc'", 2).items.length, 0);
  assert.equal(editor.complete("'abc", 2).context, 'none');
  assert.equal(editor.complete('page.x // note', 12).context, 'none');
  assert.equal(editor.complete('123', 3).context, 'none');
  assert.equal(editor.complete('123', 3).items.length, 0);
});

test('Profile 差异与补全条数上限', () => {
  const sync = makeWorkspace();
  assert.equal(sync.editor.complete('', 0).items.some((i) => i.label === 'await'), false);
  const asyncWs = makeWorkspace({ profile: 'async-read' });
  const awaitItem = asyncWs.editor.complete('', 0).items.find((i) => i.label === 'await');
  assert.ok(awaitItem);
  assert.equal(awaitItem!.kind, 'keyword');

  const limited = makeWorkspace({ maxCompletionItems: 3 });
  assert.equal(limited.editor.complete('', 0).items.length, 3);
});

test('多行源码的补全替换区间带正确行列', () => {
  const { editor } = makeWorkspace();
  const src = 'page.x +\npage.';
  const list = editor.complete(src, src.length);
  assert.equal(list.context, 'member');
  assert.equal(list.range.startLine, 2);
  assert.equal(list.range.startColumn, 6);
  assert.equal(list.range.endColumn, 6);
  assert.ok(list.items.some((i) => i.label === 'amount'));
});
