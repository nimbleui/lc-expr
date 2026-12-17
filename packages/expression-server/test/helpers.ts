/**
 * 服务端运行时测试共用装配：带 Schema 的 page / form 上下文、标准函数库、策略与 grant。
 */
import { lazyProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionValue, FunctionDefinition, FunctionRegistrySnapshot, ProviderRead,
  SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import type { TenantRuntimeConfig } from '@lowcode-expr/server';

const NUMBER: TypeRef = { kind: 'primitive', name: 'number' };
const STRING: TypeRef = { kind: 'primitive', name: 'string' };
const BOOLEAN: TypeRef = { kind: 'primitive', name: 'boolean' };

export const PAGE_SCHEMA: TypeRef = {
  kind: 'object',
  properties: {
    user: {
      type: {
        kind: 'object',
        properties: {
          age: { type: NUMBER },
          name: { type: STRING },
          enabled: { type: BOOLEAN },
        },
      },
    },
    amount: { type: NUMBER },
    title: { type: STRING },
  },
};

export const FORM_SCHEMA: TypeRef = {
  kind: 'object',
  properties: { fieldA: { type: STRING } },
};

const VALUES: Record<string, unknown> = {
  page: { user: { age: 20, name: 'Zhang San', enabled: true }, amount: 100, title: 'Hello' },
  form: { fieldA: 'x' },
};

function readValue(namespace: string, path: readonly (string | number)[]): ProviderRead {
  if (!(namespace in VALUES)) return { status: 'missing' };
  let cur: unknown = VALUES[namespace];
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object') return { status: 'missing' };
    if (!(seg in (cur as Record<string | number, unknown>))) return { status: 'missing' };
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return { status: 'ok', value: cur as ExpressionValue };
}

export const STANDARD_REGISTRY: FunctionRegistrySnapshot = registerStandardFunctions().buildSnapshot();

/** 标准函数 + 一个受控异步读取函数（async-read 专用），用于验证 evaluateAsync 路径。 */
export function makeAsyncRegistry(): FunctionRegistrySnapshot {
  const asyncDef: FunctionDefinition = {
    name: 'fetchName',
    version: '1.0.0',
    description: '测试用受控异步读取：返回 name-<id>',
    category: 'platform',
    params: [{ name: 'id', type: NUMBER, required: true }],
    returns: STRING,
    pure: true,
    async: true,
    trust: 'platform',
    allowedProfiles: ['async-read'],
    requiredCapabilities: ['async'],
    cost: 1,
    execute: async (args) => `name-${String(args[0])}`,
  };
  const builder = registerStandardFunctions();
  const r = builder.register(asyncDef);
  if (!r.ok) throw new Error(`failed to register async test function: ${r.error.code}`);
  return builder.buildSnapshot();
}

export function makeScope() {
  return lazyProvider({
    namespaces: ['page', 'form'],
    read: (namespace, path) => readValue(namespace, path),
    schema: (namespace) => (namespace === 'page' ? PAGE_SCHEMA : namespace === 'form' ? FORM_SCHEMA : undefined),
    version: () => 1,
  });
}

export function makePolicy(overrides: Partial<SecurityPolicy> = {}): SecurityPolicy {
  return {
    tenantId: 't1',
    userId: 'svc-server',
    permissions: [],
    allowedNamespaces: ['page', 'form'],
    allowedFunctions: STANDARD_REGISTRY.definitions.map((d) => d.name),
    allowedProperties: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
    ],
    maxExecutionTime: 500,
    policyVersion: 'v1',
    ...overrides,
  };
}

export function makeTenantConfig(overrides: Partial<TenantRuntimeConfig> = {}): TenantRuntimeConfig {
  return {
    tenantId: 't1',
    languageVersion: '1.0.0',
    policy: makePolicy(),
    registry: STANDARD_REGISTRY,
    scope: makeScope(),
    ...overrides,
  };
}

export function makeGrant(overrides: Partial<CapabilityGrant> = {}): CapabilityGrant {
  return {
    subjectId: 'u1',
    tenantId: 't1',
    profile: 'pure-sync',
    namespaces: ['page', 'form'],
    functions: STANDARD_REGISTRY.definitions.map((d) => d.name),
    capabilities: ['read:page', 'read:form'],
    propertyRules: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
    ],
    policyVersion: 'v1',
    ...overrides,
  };
}
