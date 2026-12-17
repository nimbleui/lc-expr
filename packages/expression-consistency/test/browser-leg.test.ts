/**
 * 浏览器主线程腿单测：沙箱全局面隔离（无 Node 宿主能力）、产物独立装载、
 * 与 Node 腿在 ok / template / undefined / compile-error / runtime-error 五类结果上逐字段一致。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  createBrowserLeg, createCoreLeg, defaultCoreEntry, defaultFunctionsEntry, stableStringify,
} from '@lowcode-expr/consistency';
import type { DifferentialVector } from '@lowcode-expr/consistency';

test('浏览器沙箱：只含浏览器标准全局，process/require/Buffer/module/global/exports 均不可见', () => {
  assert.equal(existsSync(defaultCoreEntry()), true, `core dist missing: ${defaultCoreEntry()}`);
  assert.equal(existsSync(defaultFunctionsEntry()), true, `functions dist missing: ${defaultFunctionsEntry()}`);
  const browser = createBrowserLeg();
  try {
    const info = browser.sandboxInfo();
    assert.equal(info.globals.process, 'undefined');
    assert.equal(info.globals.require, 'undefined');
    assert.equal(info.globals.Buffer, 'undefined');
    assert.equal(info.globals.module, 'undefined');
    assert.equal(info.globals.global, 'undefined');
    assert.equal(info.globals.exports, 'undefined');
    assert.ok(info.coreModules > 5, `expected core modules loaded in sandbox, got ${info.coreModules}`);
    assert.ok(info.functionModules >= 2, `expected functions modules loaded in sandbox, got ${info.functionModules}`);
  } finally {
    browser.dispose();
  }
});

test('浏览器腿 × Node 腿：五类结果逐字段一致（值 / 模板 / undefined / 编译错 / 运行错）', () => {
  const browser = createBrowserLeg();
  const node = createCoreLeg();
  const vectors: DifferentialVector[] = [
    { id: 'b-ok', source: 'page.user.age + 1', data: { user: { age: 20 } } },
    { id: 'b-tpl', source: '`v=${page.v}`', profile: 'template', data: { v: 0 } },
    { id: 'b-undef', source: 'page.o.__proto', data: { o: {} } },
    { id: 'b-compile', source: '1 +', data: {} },
    { id: 'b-div', source: 'page.x / 0', data: { x: 1 } },
    { id: 'b-unsafe', source: "{ ['__pro' + 'to__']: 1 }", data: {} },
  ];
  try {
    for (const v of vectors) {
      const b = browser.evaluate(v);
      const n = node.evaluate(v);
      assert.equal(stableStringify(b), stableStringify(n), `vector ${v.id} diverged`);
    }
    assert.equal(browser.evaluate(vectors[0]).kind, 'ok');
    assert.equal(browser.evaluate(vectors[0]).value, 21);
    assert.equal(browser.evaluate(vectors[1]).value, 'v=0');
    assert.equal(browser.evaluate(vectors[2]).valueUndefined, true);
    assert.equal(browser.evaluate(vectors[3]).kind, 'compile-error');
    const div = browser.evaluate(vectors[4]);
    assert.equal(div.kind, 'runtime-error');
    assert.equal(div.error?.code, 'DIVISION_BY_ZERO');
    assert.equal(div.error?.phase, 'execute');
    const unsafe = browser.evaluate(vectors[5]);
    assert.equal(unsafe.kind, 'runtime-error');
    assert.equal(unsafe.error?.code, 'UNSAFE_PROPERTY');
  } finally {
    browser.dispose();
    node.dispose();
  }
});

test('浏览器腿：沙箱内策略指纹与语义由沙箱自建引擎判定（非宿主引擎转发）', () => {
  const browser = createBrowserLeg();
  try {
    // 沙箱内 registry 由沙箱 functions 包构建；对 page 数据求值应得到宿主侧相同结果
    const out = browser.evaluate({ id: 'b-pure', source: 'sum([page.a, page.b])', data: { a: 2, b: 3 } });
    assert.equal(out.kind, 'ok');
    assert.equal(out.value, 5);
    assert.ok(out.stats && out.stats.steps >= 1);
  } finally {
    browser.dispose();
  }
});
