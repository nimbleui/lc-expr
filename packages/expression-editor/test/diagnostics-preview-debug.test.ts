/**
 * 诊断 / 执行预览 / 调试视图 / 可视化条件构建器测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conditionSpecToSource } from '@lowcode-expr/editor';
import { makeGrant, makeWorkspace } from './helpers';

test('诊断：合法表达式零诊断；语法错误带精确区间', () => {
  const { editor } = makeWorkspace();
  assert.deepEqual(editor.diagnose('page.user.age >= 18'), []);
  const src = 'page.amount >=';
  const ds = editor.diagnose(src);
  const err = ds.find((d) => d.severity === 'error')!;
  assert.ok(err);
  assert.equal(err.phase, 'parse');
  assert.ok(err.range !== null);
  assert.ok(err.range!.startOffset <= src.length);
  assert.equal(err.range!.startLine, 1);
});

test('诊断：未声明变量与危险键定位到属性段', () => {
  const { editor } = makeWorkspace();
  const src = 'page.user.nope === 1';
  const err = editor.diagnose(src).find((d) => d.code === 'SEM_UNKNOWN_VARIABLE');
  assert.ok(err);
  assert.equal(err!.severity, 'error');
  assert.equal(err!.phase, 'semantic');
  assert.equal(src.slice(err!.range!.startOffset, err!.range!.endOffset), 'nope');

  const unsafeSrc = 'page.user.__proto__';
  const unsafe = editor.diagnose(unsafeSrc).find((d) => d.code === 'UNSAFE_PROPERTY');
  assert.ok(unsafe);
  assert.equal(unsafeSrc.slice(unsafe!.range!.startOffset, unsafe!.range!.endOffset), '__proto__');
});

test('诊断：静态类型 warning 不阻断、定位违反侧实参；未知函数定位 callee', () => {
  const { editor } = makeWorkspace();
  const src = 'trim(1)';
  const ds = editor.diagnose(src);
  const warn = ds.find((d) => d.code === 'TYPE_MISMATCH');
  assert.ok(warn);
  assert.equal(warn!.severity, 'warning');
  assert.equal(warn!.phase, 'type');
  assert.equal(src.slice(warn!.range!.startOffset, warn!.range!.endOffset), '1');
  assert.equal(ds.some((d) => d.severity === 'error'), false);

  const fsrc = 'nope(page.amount)';
  const ferr = editor.diagnose(fsrc).find((d) => d.code === 'UNKNOWN_FUNCTION');
  assert.ok(ferr);
  assert.equal(fsrc.slice(ferr!.range!.startOffset, ferr!.range!.endOffset), 'nope');
});

test('诊断：expectedType 约束；dispose 后为无区间诊断（range=null）', () => {
  const ws = makeWorkspace({ expectedType: { kind: 'primitive', name: 'number' } });
  const ds = ws.editor.diagnose("'abc'");
  const err = ds.find((d) => d.code === 'TYPE_MISMATCH' && d.severity === 'error');
  assert.ok(err);
  assert.equal(err!.range!.startOffset, 0);
  assert.equal(err!.range!.endOffset, 5);
  ws.engine.dispose();
  const disposed = ws.editor.diagnose('page.amount');
  assert.equal(disposed.length, 1);
  assert.equal(disposed[0].code, 'ENGINE_DISPOSED');
  assert.equal(disposed[0].phase, 'artifact');
  assert.equal(disposed[0].range, null);
});

test('执行预览：成功路径返回 value / trace / stats', () => {
  const { editor, scope } = makeWorkspace();
  const r = editor.preview('page.user.age + page.amount', { grant: makeGrant(), scope });
  assert.equal(r.status, 'ok');
  assert.equal(r.value, 120);
  assert.ok(r.trace);
  assert.equal(r.trace!.events.some((e) => e.kind === 'read'), true);
  const exit = r.trace!.events[r.trace!.events.length - 1];
  assert.equal(exit.kind, 'exit');
  if (exit.kind === 'exit') assert.equal(exit.result, 'ok');
  assert.ok(r.stats);
  assert.ok(r.stats!.steps > 0);
  assert.equal(r.error, undefined);
});

test('执行预览：编译失败 / 上下文失败 / 运行期错误 / 越权四态', () => {
  const { editor, scope } = makeWorkspace();
  const compileErr = editor.preview('page.amount >=', { grant: makeGrant(), scope });
  assert.equal(compileErr.status, 'compile-error');
  assert.ok(compileErr.diagnostics.some((d) => d.severity === 'error'));
  assert.equal(compileErr.value, undefined);

  const ctxErr = editor.preview('page.amount', { grant: makeGrant({ tenantId: 't-other' }), scope });
  assert.equal(ctxErr.status, 'context-error');
  assert.equal(ctxErr.error?.code, 'CONTEXT_INVALID');
  assert.equal(ctxErr.trace, undefined);

  const runtimeErr = editor.preview('page.amount / (page.amount - 100)', { grant: makeGrant(), scope });
  assert.equal(runtimeErr.status, 'runtime-error');
  assert.equal(runtimeErr.error?.code, 'DIVISION_BY_ZERO');
  assert.ok(runtimeErr.trace);
  const exit = runtimeErr.trace!.events[runtimeErr.trace!.events.length - 1];
  assert.equal(exit.kind, 'exit');
  if (exit.kind === 'exit') assert.equal(exit.result, 'error');

  const denied = editor.preview('page.amount', { grant: makeGrant({ namespaces: [] }), scope });
  assert.equal(denied.status, 'runtime-error');
  assert.equal(denied.error?.code, 'ACCESS_DENIED');
});

test('调试视图：AST 先序展开 + 诊断；无模拟上下文时无轨迹', () => {
  const { editor } = makeWorkspace();
  const src = 'page.user.age >= 18 && page.user.enabled';
  const view = editor.debug(src);
  assert.equal(view.diagnostics.length, 0);
  assert.ok(view.ast.length > 0);
  assert.equal(view.ast[0].kind, 'Binary');
  assert.equal(view.ast[0].summary, 'Binary &&');
  assert.equal(view.ast[0].path, '0');
  assert.equal(view.astText.split('\n').length, view.ast.length);
  assert.ok(view.astText.includes('Binary >='));
  assert.ok(view.astText.includes('Member .age'));
  assert.ok(view.astText.includes('Literal 18'));
  assert.ok(view.astText.includes('Identifier page'));
  assert.equal(view.trace, undefined);
  const member = view.ast.find((n) => n.kind === 'Member' && n.summary === 'Member .age')!;
  assert.equal(member.depth > 0, true);
  assert.equal(member.path.startsWith('0.'), true);
  assert.equal(member.spanText, 'page.user.age');
});

test('调试视图：带模拟上下文输出轨迹行；语法错误时 ast 为空', () => {
  const { editor, scope } = makeWorkspace();
  const view = editor.debug("trim(page.title) === 'Hello' && page.amount > 50", { grant: makeGrant(), scope });
  assert.ok(view.trace);
  assert.ok(view.traceText!.includes('[0] read page.title -> string'));
  assert.ok(view.traceText!.includes('call trim@1.0.0'));
  assert.ok(view.traceText!.includes('exit ok'));
  assert.equal(view.trace!.every((l) => l.text.startsWith(`[${l.index}] `)), true);

  const bad = editor.debug('page.');
  assert.deepEqual([...bad.ast], []);
  assert.equal(bad.astText, '');
  assert.ok(bad.diagnostics.some((d) => d.severity === 'error'));
});

test('条件构建器：比较与组合序列化、括号策略与非法输入', () => {
  assert.equal(
    conditionSpecToSource({ kind: 'comparison', path: 'page.user.age', operator: '>=', value: 18 }),
    'page.user.age >= 18',
  );
  assert.equal(
    conditionSpecToSource({ kind: 'comparison', path: 'page.title', operator: '==', value: 'a"b' }),
    'page.title == "a\\"b"',
  );
  assert.equal(conditionSpecToSource({
    kind: 'group', combinator: 'and', items: [
      { kind: 'comparison', path: 'page.user.age', operator: '>=', value: 18 },
      { kind: 'comparison', path: 'page.user.enabled', operator: '===', value: true },
    ],
  }), 'page.user.age >= 18 && page.user.enabled === true');

  const nested = conditionSpecToSource({
    kind: 'group', combinator: 'and', items: [
      { kind: 'comparison', path: 'page.user.age', operator: '>=', value: 18 },
      {
        kind: 'group', combinator: 'or', items: [
          { kind: 'comparison', path: 'page.title', operator: '==', value: 'a' },
          { kind: 'comparison', path: 'page.amount', operator: '>', value: 10 },
        ],
      },
    ],
  });
  assert.equal(nested, 'page.user.age >= 18 && (page.title == "a" || page.amount > 10)');

  const flat = conditionSpecToSource({
    kind: 'group', combinator: 'and', items: [
      {
        kind: 'group', combinator: 'and', items: [
          { kind: 'comparison', path: 'page.amount', operator: '>', value: 0 },
          { kind: 'comparison', path: 'page.amount', operator: '<', value: 10 },
        ],
      },
      {
        kind: 'group', combinator: 'or', items: [
          { kind: 'comparison', path: 'page.title', operator: '!=', value: null },
        ],
      },
    ],
  });
  assert.equal(flat, 'page.amount > 0 && page.amount < 10 && page.title != null');

  assert.throws(() => conditionSpecToSource(null as never), TypeError);
  assert.throws(() => conditionSpecToSource({ kind: 'comparison', path: 'page..x', operator: '>=', value: 1 }), RangeError);
  assert.throws(() => conditionSpecToSource({ kind: 'comparison', path: 'page.x', operator: 'in' as never, value: 1 }), RangeError);
  assert.throws(() => conditionSpecToSource({ kind: 'comparison', path: 'page.x', operator: '>', value: Number.NaN }), RangeError);
  assert.throws(() => conditionSpecToSource({ kind: 'group', combinator: 'and', items: [] }), RangeError);
  assert.throws(() => conditionSpecToSource({ kind: 'comparison', path: 'page.x', operator: '>', value: {} as never }), TypeError);
});

test('条件构建器：与代码编辑器共用解析/编译链路', () => {
  const { editor, scope } = makeWorkspace();
  const built = editor.buildCondition({
    kind: 'group', combinator: 'and', items: [
      { kind: 'comparison', path: 'page.user.age', operator: '>=', value: 18 },
      { kind: 'comparison', path: 'page.user.enabled', operator: '===', value: true },
    ],
  });
  assert.equal(built.source, 'page.user.age >= 18 && page.user.enabled === true');
  assert.equal(built.success, true);
  assert.equal(built.ast?.kind, 'Binary');
  assert.equal(built.diagnostics.length, 0);
  const preview = editor.preview(built.source, { grant: makeGrant(), scope });
  assert.equal(preview.status, 'ok');
  assert.equal(preview.value, true);

  const bad = editor.buildCondition({ kind: 'comparison', path: 'page.user.nope', operator: '==', value: 1 });
  assert.equal(bad.success, false);
  assert.ok(bad.ast !== null);
  assert.ok(bad.diagnostics.some((d) => d.code === 'SEM_UNKNOWN_VARIABLE'));
});
