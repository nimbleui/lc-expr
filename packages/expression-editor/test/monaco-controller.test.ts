/**
 * Monaco 薄适配层与 Vue 无框架控制器测试（不依赖 monaco-editor / vue 运行时）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HIGHLIGHT_TOKEN_NAME, createExpressionEditorController, createMonarchGrammar, positionToOffset,
  registerMonacoExpressionLanguage,
} from '@lowcode-expr/editor';
import type {
  MonacoCompletionProviderLike, MonacoFormattingProviderLike, MonacoHoverProviderLike, MonacoLike,
  MonacoMarkerLike, MonacoModelLike,
} from '@lowcode-expr/editor';
import { makeWorkspace } from './helpers';

function makeModel(source: string): MonacoModelLike {
  return {
    getValue: () => source,
    getOffsetAt: (pos) => positionToOffset(source, pos.lineNumber, pos.column),
  };
}

function makeFakeMonaco() {
  const registered: { selector?: unknown; config?: unknown; monarch?: unknown } = {};
  const providers: {
    completion?: MonacoCompletionProviderLike;
    hover?: MonacoHoverProviderLike;
    formatting?: MonacoFormattingProviderLike;
  } = {};
  const markerCalls: { owner: string; markers: readonly MonacoMarkerLike[] }[] = [];
  const disposed: string[] = [];
  const disposable = (name: string) => ({ dispose() { disposed.push(name); } });
  const monaco: MonacoLike = {
    languages: {
      register(selector) { registered.selector = selector; return disposable('register'); },
      setLanguageConfiguration(id, configuration) { registered.config = { id, configuration }; return disposable('config'); },
      setMonarchTokensProvider(id, grammar) { registered.monarch = { id, grammar }; return disposable('monarch'); },
      registerCompletionItemProvider(id, provider) { providers.completion = provider; return disposable('completion'); },
      registerHoverProvider(id, provider) { providers.hover = provider; return disposable('hover'); },
      registerDocumentFormattingEditProvider(id, provider) { providers.formatting = provider; return disposable('formatting'); },
      CompletionItemKind: { Function: 1, Module: 7, Property: 8, Keyword: 16, Value: 12, Variable: 4 },
    },
    editor: {
      setModelMarkers(_model, owner, markers) { markerCalls.push({ owner, markers }); },
    },
    MarkerSeverity: { Error: 8, Warning: 4, Hint: 1 },
  };
  return { monaco, registered, providers, markerCalls, disposed };
}

test('Monaco 接入：注册语言 / 配置 / Monarch / 五个 provider，dispose 幂等释放', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  const binding = registerMonacoExpressionLanguage(fake.monaco, editor);
  assert.equal(binding.languageId, 'expression-dsl');
  assert.equal(binding.owner, 'expression-dsl');
  assert.deepEqual(fake.registered.selector, { id: 'expression-dsl', extensions: ['.expr'], aliases: ['Expression DSL'] });
  assert.ok(fake.providers.completion && fake.providers.hover && fake.providers.formatting);
  assert.equal(fake.disposed.length, 0);
  binding.dispose();
  assert.equal(fake.disposed.length, 6);
  binding.dispose();
  assert.equal(fake.disposed.length, 6);
  assert.throws(() => registerMonacoExpressionLanguage(null as never, editor), TypeError);
});

test('Monarch 语法：关键字 / 字面量分离，注释、字符串、模板状态齐备', () => {
  const g = createMonarchGrammar();
  assert.ok(g.literals.includes('true'));
  assert.ok(g.keywords.includes('await'));
  assert.equal(g.keywords.includes('true'), false);
  assert.ok(g.tokenizer.root.length > 0);
  for (const state of ['blockComment', 'doubleString', 'singleString', 'template']) {
    assert.ok(Array.isArray(g.tokenizer[state]), state);
  }
  assert.equal(HIGHLIGHT_TOKEN_NAME.namespace, 'namespace');
});

test('Monaco 补全 provider：位置换算、suggestion 映射与替换区间', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  registerMonacoExpressionLanguage(fake.monaco, editor);
  const p = fake.providers.completion!;
  const member = p.provideCompletionItems(makeModel('page.'), { lineNumber: 1, column: 6 });
  const amount = member.suggestions.find((s) => s.label === 'amount');
  assert.ok(amount);
  assert.equal(amount!.kind, 8);
  assert.equal(amount!.detail, 'number');
  assert.deepEqual(amount!.range, { startLineNumber: 1, startColumn: 6, endLineNumber: 1, endColumn: 6 });
  const partial = p.provideCompletionItems(makeModel('tr'), { lineNumber: 1, column: 3 });
  assert.deepEqual(partial.suggestions.map((s) => s.label), ['trim', 'try', 'true']);
  const trim = partial.suggestions[0];
  assert.equal(trim.kind, 1);
  assert.equal(trim.detail, 'trim(value: string): string');
  assert.ok(trim.documentation?.includes('去除首尾空白'));
  assert.deepEqual(trim.range, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 });
});

test('Monaco hover provider：markdown 内容与 range；无命中返回 null', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  registerMonacoExpressionLanguage(fake.monaco, editor);
  const h = fake.providers.hover!;
  const res = h.provideHover(makeModel('trim(page.title)'), { lineNumber: 1, column: 2 });
  assert.ok(res);
  assert.ok(res!.contents[0].value.includes('trim(value: string): string'));
  assert.deepEqual(res!.range, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 5 });
  assert.equal(h.provideHover(makeModel('page.x + 1'), { lineNumber: 1, column: 8 }), null);
});

test('Monaco 格式化 provider：仅变更时返回编辑，全文区间覆盖多行源码', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  registerMonacoExpressionLanguage(fake.monaco, editor);
  const f = fake.providers.formatting!;
  const edits = f.provideDocumentFormattingEdits(makeModel('page.x>=1'));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].text, 'page.x >= 1');
  assert.deepEqual(edits[0].range, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 10 });
  assert.equal(f.provideDocumentFormattingEdits(makeModel('page.x >= 1')).length, 0);
  const multi = f.provideDocumentFormattingEdits(makeModel('page.x>=\n1'));
  assert.equal(multi.length, 1);
  assert.equal(multi[0].text, 'page.x >= 1');
  assert.equal(multi[0].range.endLineNumber, 2);
  assert.equal(multi[0].range.endColumn, 2);
});

test('Monaco 诊断：refreshDiagnostics 写入 markers（severity / 行列 / owner），合法表达式清空', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  const binding = registerMonacoExpressionLanguage(fake.monaco, editor);
  const warn = binding.refreshDiagnostics(makeModel('trim(1)'));
  assert.equal(warn.length, 1);
  assert.equal(warn[0].code, 'TYPE_MISMATCH');
  assert.equal(warn[0].severity, 4);
  assert.equal(warn[0].source, 'expression-dsl');
  assert.equal(warn[0].startColumn, 6);
  assert.equal(warn[0].endColumn, 7);
  assert.equal(fake.markerCalls.length, 1);
  assert.equal(fake.markerCalls[0].owner, 'expression-dsl');
  assert.equal(fake.markerCalls[0].markers.length, 1);

  const errs = binding.refreshDiagnostics(makeModel('page.amount >='));
  assert.ok(errs.length >= 1);
  assert.equal(errs.some((m) => m.severity === 8), true);
  assert.equal(binding.refreshDiagnostics(makeModel('page.amount >= 1')).length, 0);
});

test('Monaco 自定义 languageId / owner 透传到注册与 markers', () => {
  const { editor } = makeWorkspace();
  const fake = makeFakeMonaco();
  const binding = registerMonacoExpressionLanguage(fake.monaco, editor, { languageId: 'my-expr', owner: 'my-owner' });
  assert.equal(binding.languageId, 'my-expr');
  assert.equal(binding.owner, 'my-owner');
  assert.equal((fake.registered.selector as { id: string }).id, 'my-expr');
  binding.refreshDiagnostics(makeModel('page.amount >= 1'));
  assert.equal(fake.markerCalls[0].owner, 'my-owner');
});

test('控制器：状态快照、setSource 重算、同值不通知、旧快照不被改写', () => {
  const { editor } = makeWorkspace();
  const controller = createExpressionEditorController(editor, 'page.amount + 1');
  const s1 = controller.getState();
  assert.equal(s1.source, 'page.amount + 1');
  assert.equal(s1.diagnostics.length, 0);
  assert.equal(s1.dependencies.ok, true);
  assert.ok(s1.variables.length > 0);
  assert.equal(s1.functions.length, 36);
  assert.equal(s1.version, 1);

  const seen: number[] = [];
  const unsub = controller.subscribe((s) => seen.push(s.version));
  controller.setSource('page.amount + 1');
  assert.deepEqual(seen, []);
  controller.setSource('page.amount >=');
  assert.deepEqual(seen, [2]);
  assert.equal(controller.getState().diagnostics.some((d) => d.severity === 'error'), true);
  assert.equal(controller.getState().dependencies.ok, false);
  assert.equal(s1.diagnostics.length, 0);
  unsub();
  controller.setSource('page.amount + 2');
  assert.deepEqual(seen, [2]);
});

test('控制器：refresh 强制重算、dispose 停止通知、装配校验', () => {
  const { editor } = makeWorkspace();
  const controller = createExpressionEditorController(editor);
  const seen: number[] = [];
  controller.subscribe((s) => seen.push(s.version));
  controller.refresh();
  assert.deepEqual(seen, [2]);
  controller.dispose();
  controller.setSource('page.amount');
  controller.refresh();
  assert.deepEqual(seen, [2]);

  assert.throws(() => createExpressionEditorController(null as never), TypeError);
  const c2 = createExpressionEditorController(editor);
  assert.throws(() => c2.setSource(123 as never), TypeError);
  assert.throws(() => c2.subscribe('x' as never), TypeError);
});
