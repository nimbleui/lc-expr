/**
 * 前后端一致性（服务端腿）：把附录 A/E 的 golden vectors 全量经服务端运行时跑一遍，
 * 用 testkit 的同一套断言工具与冻结 oracle 对账——证明服务端运行时没有复制或改写任何求值语义。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionProfile, ExpressionValue, Result, SecurityPolicy,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { assertDiagnostics, assertRuntime, semanticsVectors } from '@lowcode-expr/testkit';
import { createServerRuntime } from '@lowcode-expr/server';

const registry = registerStandardFunctions().buildSnapshot();
const policy: SecurityPolicy = {
  tenantId: 't-v',
  policyVersion: 'v1',
  userId: 'svc-vector',
  permissions: [],
  allowedNamespaces: ['page', 'form', 'env'],
  allowedFunctions: registry.definitions.map((d) => d.name),
  allowedProperties: [
    { namespace: 'page', pathPattern: '**', access: 'read' },
    { namespace: 'form', pathPattern: '**', access: 'read' },
    { namespace: 'env', pathPattern: '**', access: 'read' },
  ],
  maxExecutionTime: 500,
};
const baseGrant: CapabilityGrant = {
  subjectId: 's-v',
  tenantId: 't-v',
  profile: 'transform',
  namespaces: ['page', 'form', 'env'],
  functions: policy.allowedFunctions,
  capabilities: [],
  propertyRules: policy.allowedProperties ?? [],
  policyVersion: 'v1',
};

interface Vector {
  id: string;
  source: string;
  profile?: ExpressionProfile;
  data?: Record<string, unknown>;
  expect: {
    ok?: boolean; value?: unknown; valueUndefined?: boolean;
    errorCode?: string; errorPhase?: string; errorDetails?: Record<string, string | number | boolean>;
    compileError?: string; params?: Record<string, string | number | boolean>; warning?: string;
    noWarning?: string;
  };
}

test('服务端运行时 × golden vectors（附录 A/E oracle）逐条一致', () => {
  const vectors = semanticsVectors.vectors as Vector[];
  const problems: string[] = [];
  let checked = 0;
  for (const v of vectors) {
    const profile = v.profile ?? 'transform';
    const scope = snapshotProvider({
      values: { page: v.data ?? {}, form: {}, env: {} },
      versions: { page: 1, form: 1, env: 1 },
    });
    const runtime = createServerRuntime({
      tenants: [{ tenantId: 't-v', languageVersion: '1.0', policy, registry, scope }],
    });
    const res = runtime.evaluate({
      tenantId: 't-v', source: v.source, profile,
      grant: { ...baseGrant, profile }, traceId: `srv-${v.id}`,
    });
    runtime.dispose();
    checked++;

    if (v.expect.compileError !== undefined) {
      if (res.status !== 'compile-error') {
        problems.push(`${v.id}: expected compile-error, got ${res.status} ${res.error?.code ?? ''}`);
        continue;
      }
      const probs = assertDiagnostics(
        (res.diagnostics ?? []).filter((d) => d.severity === 'error'),
        [{ code: v.expect.compileError, params: v.expect.params }],
      );
      if (probs.length > 0) problems.push(`${v.id}: ${probs.join('; ')}`);
      continue;
    }

    if (v.expect.warning !== undefined
      && !(res.diagnostics ?? []).some((d) => d.code === v.expect.warning && d.severity === 'warning')) {
      problems.push(`${v.id}: missing warning ${v.expect.warning}`);
    }
    if (v.expect.noWarning !== undefined
      && (res.diagnostics ?? []).some((d) => d.code === v.expect.noWarning && d.severity === 'warning')) {
      problems.push(`${v.id}: unexpected warning ${v.expect.noWarning}`);
    }
    if (res.status !== 'ok' && res.status !== 'runtime-error') {
      problems.push(`${v.id}: unexpected status ${res.status} ${res.error?.code ?? ''}`);
      continue;
    }
    const result: Result<ExpressionValue> = res.ok
      ? { ok: true, value: res.value as ExpressionValue }
      : { ok: false, error: res.error! };
    const probs = assertRuntime(result, {
      ok: v.expect.ok ?? true,
      value: v.expect.valueUndefined ? undefined : v.expect.value,
      errorCode: v.expect.errorCode,
      errorPhase: v.expect.errorPhase,
      errorDetails: v.expect.errorDetails,
    });
    if (probs.length > 0) problems.push(`${v.id}: ${probs.join('; ')}`);
    if (v.expect.valueUndefined && !(res.ok && res.value === undefined)) {
      problems.push(`${v.id}: expected ok with undefined value`);
    }
  }
  assert.ok(checked > 0, 'vectors must not be empty');
  assert.deepEqual(problems, [], problems.slice(0, 12).join('\n'));
});
