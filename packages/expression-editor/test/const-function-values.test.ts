/**
 * 编辑器对 1.2.0 新增语法（`const name = value; body` 与函数值）的支持：
 * 高亮 / 补全 / 悬浮 / 格式化 / 诊断 / 预览 / 调试视图。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGrant, makeWorkspace } from './helpers';

test('高亮与补全：const 作为关键字出现，补全列表含 const', () => {
  const { editor } = makeWorkspace();
  const tokens = editor.highlight('const f = x => x + 1; f(2)');
  const kw = tokens.find((t) => t.range.startOffset === 0);
  assert.ok(kw);
  assert.equal(kw!.kind, 'keyword');
  const items = editor.complete('con', 3).items.map((i) => i.label);
  assert.ok(items.includes('const'));
});

test('悬浮提示：const / = / ; / => 均有说明', () => {
  const { editor } = makeWorkspace();
  const src = 'const f = x => x + 1; f(2)';
  const constHover = editor.hover(src, 1);
  assert.ok(constHover);
  assert.equal(constHover!.title, 'const');
  assert.ok((constHover!.description ?? '').includes('const name = value; body'));
  const eqHover = editor.hover(src, 8);
  assert.ok(eqHover);
  assert.equal(eqHover!.title, '=');
  const arrowHover = editor.hover(src, 12);
  assert.ok(arrowHover);
  assert.equal(arrowHover!.title, '=>');
  assert.ok((arrowHover!.description ?? '').includes('值绑定'));
  // 光标前有空白时才落在 ';' 自身（紧贴前一 Token 末尾的左偏规则会把光标归给前一枚）
  const semiHover = editor.hover('const x = 1 ; x', 12);
  assert.ok(semiHover);
  assert.equal(semiHover!.title, ';');
});

test('格式化：const 与函数值规范空白，幂等；解析失败原样返回', () => {
  const { editor } = makeWorkspace();
  const cases: ReadonlyArray<[string, string]> = [
    ['const x=1;x+2', 'const x = 1; x + 2'],
    ['const x=-1;x', 'const x = -1; x'],
    ['const f=x=>x*2;f(1)', 'const f = x => x * 2; f(1)'],
    ['const add=(a,b)=>a+b;add(1,2)', 'const add = (a, b) => a + b; add(1, 2)'],
    ['const x = (const y = 1; y); x', 'const x = (const y = 1; y); x'],
  ];
  for (const [src, want] of cases) {
    const r = editor.format(src);
    assert.equal(r.formatted, want, src);
    assert.equal(editor.format(r.formatted).formatted, want, `幂等：${src}`);
  }
  const bad = editor.format('const x = ; 1');
  assert.equal(bad.changed, false);
  assert.equal(bad.formatted, 'const x = ; 1');
  assert.ok(bad.diagnostics.some((d) => d.severity === 'error'));
});

test('诊断与预览：函数值可求值，const 遮蔽报 SEM_AMBIGUOUS_BINDING', () => {
  const { editor, scope } = makeWorkspace();
  assert.deepEqual(editor.diagnose('const f = x => x * 2; f(page.amount)'), []);
  const preview = editor.preview('const f = x => x * 2; f(page.amount)', { grant: makeGrant(), scope });
  assert.equal(preview.status, 'ok');
  assert.equal(preview.value, 200);
  const shadow = editor.diagnose('const page = 1; page');
  assert.ok(shadow.some((d) => d.code === 'SEM_AMBIGUOUS_BINDING'));
});

test('调试视图：Let 节点摘要与子节点展开', () => {
  const { editor, scope } = makeWorkspace();
  const src = 'const f = x => x * 2; f(3)';
  const view = editor.debug(src, { grant: makeGrant(), scope });
  assert.equal(view.diagnostics.length, 0);
  assert.equal(view.ast[0].kind, 'Let');
  assert.equal(view.ast[0].summary, 'Let f = …; …');
  assert.ok(view.ast.some((n) => n.kind === 'ArrowFunction'));
  assert.ok(view.traceText!.includes('exit ok'));
});
