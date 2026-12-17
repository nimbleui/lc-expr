/**
 * 编辑器测试共用装配：带 Schema 的 page / form 上下文、标准函数库、租户策略与 grant。
 * 所有用例共享同一份 Schema 与模拟数据，保证补全 / hover / 面板 / 预览看到的是同一套世界。
 */
import { createExpressionEngine, lazyProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant, ExpressionProfile, ExpressionValue, ProviderRead, SecurityPolicy, TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { createExpressionEditor } from '@lowcode-expr/editor';
import type { ExpressionEditor } from '@lowcode-expr/editor';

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
          email: { type: STRING, optional: true, readonly: true },
        },
      },
    },
    amount: { type: NUMBER },
    title: { type: STRING },
    rows: {
      type: {
        kind: 'array',
        element: {
          kind: 'object',
          properties: { id: { type: NUMBER }, title: { type: STRING } },
        },
      },
    },
  },
};

export const FORM_SCHEMA: TypeRef = {
  kind: 'object',
  properties: {
    fieldA: { type: STRING },
  },
};

const VALUES: Record<string, unknown> = {
  page: {
    user: { age: 20, name: 'Zhang San', enabled: true, email: 'z@example.com' },
    amount: 100,
    title: 'Hello',
    rows: [{ id: 1, title: 'a' }, { id: 2, title: 'b' }],
  },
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

export const STANDARD_REGISTRY = registerStandardFunctions().buildSnapshot();

export function makePolicy(): SecurityPolicy {
  return {
    tenantId: 't1',
    userId: 'u-editor',
    permissions: [],
    allowedNamespaces: ['page', 'form'],
    allowedFunctions: STANDARD_REGISTRY.definitions.map((d) => d.name),
    allowedProperties: [
      { namespace: 'page', pathPattern: '**', access: 'read' },
      { namespace: 'form', pathPattern: '**', access: 'read' },
    ],
    maxExecutionTime: 500,
    policyVersion: 'v1',
  };
}

export function makeScope() {
  return lazyProvider({
    namespaces: ['page', 'form'],
    read: (namespace, path) => readValue(namespace, path),
    schema: (namespace) => (namespace === 'page' ? PAGE_SCHEMA : namespace === 'form' ? FORM_SCHEMA : undefined),
    version: () => 1,
  });
}

export interface Workspace {
  engine: ReturnType<typeof createExpressionEngine>;
  editor: ExpressionEditor;
  scope: ReturnType<typeof makeScope>;
}

export function makeWorkspace(options: {
  profile?: ExpressionProfile;
  withScope?: boolean;
  expectedType?: TypeRef;
  maxCompletionItems?: number;
} = {}): Workspace {
  const policy = makePolicy();
  const scope = makeScope();
  const engine = createExpressionEngine({
    languageVersion: '1.0.0',
    registry: STANDARD_REGISTRY,
    policy,
    ...(options.withScope === false ? {} : { scope }),
  });
  const editor = createExpressionEditor({
    engine,
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
    ...(options.expectedType !== undefined ? { expectedType: options.expectedType } : {}),
    ...(options.maxCompletionItems !== undefined ? { maxCompletionItems: options.maxCompletionItems } : {}),
  });
  return { engine, editor, scope };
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
