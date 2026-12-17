/**
 * Registry 与 manifest 对账测试（§6.2 / §6.4 / §6.5 规则 0 / 附录 D.4 / T2-REG-01）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRegistryBuilder } from '@lowcode-expr/core';
import type { FunctionDefinition } from '@lowcode-expr/core';
import { registerStandardFunctions, getManifest, implementations, higherOrderImplementations } from '@lowcode-expr/functions';

const base: FunctionDefinition = {
  name: 'testFn', version: '1.0.0', description: 'test', category: 'test',
  params: [{ name: 'x', type: { kind: 'primitive', name: 'number' }, required: true }],
  returns: { kind: 'primitive', name: 'number' },
  pure: true, async: false, trust: 'builtin',
  allowedProfiles: ['pure-sync'], requiredCapabilities: [], cost: 1,
  execute: ([x]) => x as number,
};

test('manifest 与实现集双向一致；§6.1 清单全覆盖（日期四函数除外）', () => {
  const manifest = getManifest();
  const names = new Set(manifest.map(m => m.name));
  for (const n of Object.keys(implementations)) assert.equal(names.has(n), true, `impl not in manifest: ${n}`);
  for (const n of Object.keys(higherOrderImplementations)) assert.equal(names.has(n), true, `HO impl not in manifest: ${n}`);
  for (const m of manifest) {
    const hasImpl = m.name in implementations || m.name in higherOrderImplementations;
    assert.equal(hasImpl, true, `manifest without impl: ${m.name}`);
  }
  for (const excluded of ['now', 'formatDate', 'dateDiff', 'addDays']) {
    assert.equal(names.has(excluded), false, `AC-04: ${excluded} 不得随标准库发布`);
  }
  assert.doesNotThrow(() => registerStandardFunctions());
});

test('entry-mismatch：execute 与 executeHigherOrder 并存或都缺 → REGISTRY_INVALID', () => {
  const builder = createRegistryBuilder();
  const both = builder.register({ ...base, executeHigherOrder: () => 1 });
  assert.equal(both.ok, false);
  if (!both.ok) assert.equal(both.error.details?.reason, 'entry-mismatch');
  const neither = builder.register({ ...base, name: 'noEntry', execute: undefined });
  assert.equal(neither.ok, false);
  if (!neither.ok) assert.equal(neither.error.details?.reason, 'entry-mismatch');
});

test('higherOrder 仅 builtin；platform 声明 → REGISTRY_INVALID', () => {
  const builder = createRegistryBuilder();
  const r = builder.register({
    ...base, name: 'hoPlatform', trust: 'platform', execute: undefined,
    executeHigherOrder: () => 1,
    higherOrder: { paramIndexes: [0], arity: 1, argumentTypes: [{ kind: 'any' }], returns: { kind: 'any' }, maxInvocations: 10, evaluationOrder: 'sequential', nested: false },
    params: [{ name: 'fn', type: { kind: 'function', params: [], returns: { kind: 'any' } }, required: true }],
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'REGISTRY_INVALID');
});

test('isolated-extension 注册 → ac-03-pending（附录 F）', () => {
  const r = createRegistryBuilder().register({ ...base, name: 'ext', trust: 'isolated-extension' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.details?.reason, 'ac-03-pending');
});

test('业务动作能力标签禁止注册；read:<未注册> 拒绝', () => {
  for (const cap of ['write:state', 'network', 'storage']) {
    const r = createRegistryBuilder().register({ ...base, name: `act_${cap.replace(':', '_')}`, requiredCapabilities: [cap] });
    assert.equal(r.ok, false);
  }
  const r = createRegistryBuilder().register({ ...base, name: 'readBad', requiredCapabilities: ['read:notRegistered'] });
  assert.equal(r.ok, false);
  const ok = createRegistryBuilder().register({ ...base, name: 'readOk', requiredCapabilities: ['read:form'] });
  assert.equal(ok.ok, true);
});

test('同 name 版本必须单调递增；同名同版本 extend 冲突整批拒绝', () => {
  const builder = createRegistryBuilder();
  assert.equal(builder.register(base).ok, true);
  const lower = builder.register({ ...base, version: '0.9.0' });
  assert.equal(lower.ok, false);
  const same = builder.register({ ...base });
  assert.equal(same.ok, false);
  const higher = builder.register({ ...base, version: '1.1.0' });
  assert.equal(higher.ok, true);

  const b2 = createRegistryBuilder();
  b2.register(base);
  assert.throws(() => b2.extend([{ ...base }]));
});

test('fingerprint：patternPolicy 变化必须改变指纹（D.4 安全字段）', () => {
  const mk = (policy: 'literal' | 'glob') => {
    const b = createRegistryBuilder();
    b.register({
      ...base, name: 'patFn',
      params: [{ name: 'p', type: { kind: 'primitive', name: 'string' }, required: true, patternPolicy: policy }],
    });
    return b.buildSnapshot().fingerprint;
  };
  assert.notEqual(mk('literal'), mk('glob'));
  assert.equal(mk('literal'), mk('literal'));
});

test('快照不可变：buildSnapshot 后 register 不影响已建快照', () => {
  const builder = createRegistryBuilder();
  builder.register(base);
  const snap = builder.buildSnapshot();
  builder.register({ ...base, name: 'another' });
  assert.equal(snap.definitions.length, 1);
  assert.equal(Object.isFrozen(snap), true);
});