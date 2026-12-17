/**
 * 编辑器对 1.3.0 新增语法（let/赋值/块/while/try/catch/throw/return/函数值属性）的支持：
 * 高亮 / 补全 / 悬浮 / 格式化 / 诊断 / 预览 / 调试视图。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGrant, makeWorkspace } from './helpers';

test('高亮：上下文关键字 let/while/try/catch 在语法位置高亮为 keyword，return/throw 为保留字', () => {
  const { editor } = makeWorkspace();
  const letTokens = editor.highlight('let x = 1; x = x + 1; x');
  assert.equal(letTokens.find((t) => t.text === 'let')!.kind, 'keyword');
  assert.equal(letTokens.find((t) => t.text === ';')!.kind, 'punctuation');
  const loopTokens = editor.highlight('let i = 0; while (i < 2) { i = i + 1 }; i');
  assert.equal(loopTokens.find((t) => t.text === 'while')!.kind, 'keyword');
  const tryTokens = editor.highlight('try { throw 1 } catch (e) { return e }');
  assert.equal(tryTokens.find((t) => t.text === 'try')!.kind, 'keyword');
  assert.equal(tryTokens.find((t) => t.text === 'catch')!.kind, 'keyword');
  assert.equal(tryTokens.find((t) => t.text === 'throw')!.kind, 'keyword');
  assert.equal(tryTokens.find((t) => t.text === 'return')!.kind, 'keyword');
});

test('补全：一般位置提供 let/while/try/return/throw 关键字', () => {
  const { editor } = makeWorkspace();
  const labels = (src: string) => editor.complete(src, src.length).items.map((i) => i.label);
  assert.ok(labels('le').includes('let'));
  assert.ok(labels('wh').includes('while'));
  assert.ok(labels('tr').includes('try'));
  assert.ok(labels('ret').includes('return'));
  assert.ok(labels('th').includes('throw'));
});

test('悬浮提示：let/while/try/catch/return/throw 与 = / ; 均有说明', () => {
  const { editor } = makeWorkspace();
  const letSrc = 'let x = 1; x';
  const letHover = editor.hover(letSrc, 0);
  assert.equal(letHover?.title, 'let');
  assert.ok((letHover?.description ?? '').includes('let name = value; body'));

  const loopSrc = 'let i = 0; while (i < 2) { i = i + 1 }; i';
  const whileHover = editor.hover(loopSrc, loopSrc.indexOf('while'));
  assert.equal(whileHover?.title, 'while');

  const trySrc = 'try { throw 1 } catch (e) { return e }';
  assert.equal(editor.hover(trySrc, trySrc.indexOf('try'))?.title, 'try');
  assert.equal(editor.hover(trySrc, trySrc.indexOf('catch'))?.title, 'catch');
  assert.equal(editor.hover(trySrc, trySrc.indexOf('throw'))?.title, 'throw');
  assert.equal(editor.hover(trySrc, trySrc.indexOf('return'))?.title, 'return');

  const eqHover = editor.hover('let x = 1; x', 6);
  assert.equal(eqHover?.title, '=');
  assert.ok((eqHover?.description ?? '').includes('let'));
});

test('格式化：let/赋值/块/while/try 规范空白且幂等；语法错误原样返回', () => {
  const { editor } = makeWorkspace();
  const cases: ReadonlyArray<[string, string]> = [
    ['let x=1;x=x+1;x', 'let x = 1; x = x + 1; x'],
    ['let x=-1;x', 'let x = -1; x'],
    ['{let x=1;x=x+1;return x}', '{ let x = 1; x = x + 1; return x }'],
    ['let i=0;while(i<3){i=i+1};i', 'let i = 0; while (i < 3) { i = i + 1 }; i'],
    ['try{throw 1}catch(e){return e}', 'try { throw 1 } catch (e) { return e }'],
    ['const f=x=>{const y=x*2;return y+1};f(3)', 'const f = x => { const y = x * 2; return y + 1 }; f(3)'],
  ];
  for (const [src, want] of cases) {
    const r = editor.format(src);
    assert.equal(r.formatted, want, src);
    assert.equal(editor.format(r.formatted).formatted, want, `幂等：${src}`);
  }
  const bad = editor.format('{ let x = 1 }');
  assert.equal(bad.changed, false);
  assert.equal(bad.formatted, '{ let x = 1 }');
  assert.ok(bad.diagnostics.some((d) => d.severity === 'error'));
});

test('诊断与预览：let/while/try/递归可求值，不可变赋值报 UNSPECIFIED_SEMANTICS', () => {
  const { editor, scope } = makeWorkspace();
  assert.deepEqual(editor.diagnose('let x = 1; x = x + 1; x'), []);
  const preview = editor.preview('let x = 1; x = x + 1; x', { grant: makeGrant(), scope });
  assert.equal(preview.status, 'ok');
  assert.equal(preview.value, 2);
  const loop = editor.preview('{ let s = 0; let i = 0; while (i < 5) { s = s + i; i = i + 1 }; return s }', { grant: makeGrant(), scope });
  assert.equal(loop.status, 'ok');
  assert.equal(loop.value, 10);
  const caught = editor.preview('try { throw 3 } catch (e) { return e * 2 }', { grant: makeGrant(), scope });
  assert.equal(caught.status, 'ok');
  assert.equal(caught.value, 6);
  const fact = editor.preview('const f = x => x <= 1 ? 1 : x * f(x - 1); f(5)', { grant: makeGrant(), scope });
  assert.equal(fact.status, 'ok');
  assert.equal(fact.value, 120);
  const bad = editor.diagnose('const x = 1; x = 2; x');
  assert.ok(bad.some((d) => d.code === 'UNSPECIFIED_SEMANTICS'));
});

test('调试视图：新节点摘要与子节点展开', () => {
  const { editor, scope } = makeWorkspace();
  const view = editor.debug('let x = 1; x = 2; x', { grant: makeGrant(), scope });
  assert.equal(view.diagnostics.length, 0);
  assert.equal(view.ast[0].kind, 'Var');
  assert.equal(view.ast[0].summary, 'Var x = …; …');
  assert.ok(view.ast.some((n) => n.kind === 'Seq' && n.summary === 'Seq ;'));
  assert.ok(view.ast.some((n) => n.kind === 'Assign' && n.summary === 'Assign x = …'));
  const tryView = editor.debug('try { throw 1 } catch (e) { return e }', { grant: makeGrant(), scope });
  assert.equal(tryView.diagnostics.length, 0);
  assert.ok(tryView.ast.some((n) => n.kind === 'Try' && n.summary === 'Try {…} Catch e'));
  assert.ok(tryView.ast.some((n) => n.kind === 'Throw' && n.summary === 'Throw …'));
});
