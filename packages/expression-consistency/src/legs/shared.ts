/**
 * 四腿共享的装配口径：租户、策略、授权快照与向量上下文。
 * 四端必须使用同一份 policy / grant / 上下文构造口径，否则差分测到的是"配置差异"而不是"实现差异"。
 */
import { snapshotProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionProfile, FunctionRegistrySnapshot, ScopeProvider, SecurityPolicy,
} from '@lowcode-expr/core';

/** 向量对账专用租户（与 expression-server/test/consistency.test.ts 同值）。 */
export const VECTOR_TENANT_ID = 't-v';
/** 向量对账语言版本（§14.1 宿主声明项）。 */
export const VECTOR_LANGUAGE_VERSION = '1.0';
/** 向量可读命名空间集合（与 golden vectors 的 page/form/env 数据槽一致）。 */
export const VECTOR_NAMESPACES: readonly string[] = Object.freeze(['page', 'form', 'env']);

/** 构造向量对账用静态策略（allowedFunctions 取注册快照全部函数名）。 */
export function buildVectorPolicy(
  registry: FunctionRegistrySnapshot,
  tenantId: string = VECTOR_TENANT_ID,
): SecurityPolicy {
  return {
    tenantId,
    policyVersion: 'v1',
    userId: 'svc-vector',
    permissions: [],
    allowedNamespaces: [...VECTOR_NAMESPACES],
    allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
      { namespace: 'env', pathPattern: '**', access: 'read' },
    ],
    maxExecutionTime: 500,
  };
}

/** 构造向量对账用主体授权快照（profile 随向量档位变化）。 */
export function buildVectorGrant(profile: ExpressionProfile, policy: SecurityPolicy): CapabilityGrant {
  return {
    subjectId: 's-v',
    tenantId: policy.tenantId,
    profile,
    namespaces: [...VECTOR_NAMESPACES],
    functions: [...(policy.allowedFunctions ?? [])],
    capabilities: [],
    propertyRules: [...(policy.allowedProperties ?? [])],
    policyVersion: policy.policyVersion,
  };
}

/** 构造向量执行上下文快照：`page` 注入向量数据，`form` / `env` 为空对象，三命名空间版本恒 1。 */
export function buildVectorScope(data: Record<string, unknown> | undefined): ScopeProvider {
  return snapshotProvider({
    values: { page: data ?? {}, form: {}, env: {} },
    versions: { page: 1, form: 1, env: 1 },
  });
}
