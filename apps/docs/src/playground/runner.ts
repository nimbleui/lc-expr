import { countNodes, createExpressionEngine, snapshotProvider } from '@lowcode-expr/core';
import type {
  CapabilityGrant,
  CompileOptions,
  Diagnostic,
  ExpressionError,
  ExpressionProfile,
  FunctionRegistrySnapshot,
  SourceSpan,
  TypeRef,
} from '@lowcode-expr/core';
import { registerStandardFunctions } from '@lowcode-expr/functions';
import { NAMESPACES } from '../data/examples';

const TENANT_ID = 'playground';
const POLICY_VERSION = '2026-12-16.1';

export interface SpanView {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

export interface DiagnosticView {
  code: string;
  severity: string;
  phase: string;
  message: string;
  span: SpanView | null;
  params?: Record<string, unknown>;
}

export interface ErrorView {
  code: string;
  phase: string;
  message: string;
  details?: unknown;
  span: SpanView | null;
}

export interface ArtifactView {
  expressionId: string;
  profile: string;
  pure: boolean;
  sourceHash: string;
  inferredType: unknown;
  nodeCount: number;
  dependencies: unknown;
  requiredCapabilities: string[];
  purityReasons: string[];
}

export interface AnalysisView {
  inferredType: unknown;
  pure: boolean;
  namespaces: string[];
  requiredCapabilities: string[];
  dependencies: unknown;
  estimatedCost: unknown;
}

export type EvaluateView =
  | { status: 'ok'; value: unknown }
  | { status: 'error'; error: ErrorView }
  | { status: 'context-error'; error: ErrorView }
  | { status: 'skipped'; reason: string };

export interface RunOutcome {
  source: string;
  profile: ExpressionProfile;
  expectedTypeLabel: string;
  contextError: string | null;
  parseOk: boolean;
  parseDiagnostics: DiagnosticView[];
  ast: unknown;
  compileSuccess: boolean;
  compileDiagnostics: DiagnosticView[];
  cacheHit: string | null;
  artifact: ArtifactView | null;
  analysis: AnalysisView | null;
  evaluate: EvaluateView;
  stats: Record<string, unknown> | null;
  elapsedMs: number;
}

export interface RunInput {
  source: string;
  profile: ExpressionProfile;
  expectedType?: TypeRef;
  expectedTypeLabel: string;
  contextText: string;
}

let registryCache: FunctionRegistrySnapshot | null = null;

function getRegistry(): FunctionRegistrySnapshot {
  if (!registryCache) {
    registryCache = registerStandardFunctions().buildSnapshot();
  }
  return registryCache;
}

function toSpanView(span: SourceSpan | undefined | null): SpanView | null {
  if (!span) return null;
  return {
    start: { offset: span.start.offset, line: span.start.line, column: span.start.column },
    end: { offset: span.end.offset, line: span.end.line, column: span.end.column },
  };
}

function toDiagnosticView(d: Diagnostic): DiagnosticView {
  const view: DiagnosticView = {
    code: d.code,
    severity: d.severity,
    phase: d.phase,
    message: d.message,
    span: toSpanView(d.span),
  };
  const params = (d as { params?: Record<string, unknown> }).params;
  if (params) view.params = params;
  return view;
}

function toErrorView(e: ExpressionError): ErrorView {
  const view: ErrorView = {
    code: e.code,
    phase: e.phase,
    message: e.message,
    span: toSpanView(e.span),
  };
  const details = (e as { details?: unknown }).details;
  if (details !== undefined) view.details = details;
  return view;
}

/** 把用户编辑的 JSON 文本转成 scope 快照值：只取 page / form / env 三个命名空间，缺省补空对象 */
function parseContext(text: string): { ok: true; values: Record<string, unknown> } | { ok: false; message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, message: `上下文不是合法 JSON：${(err as Error).message}` };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '上下文必须是 JSON 对象，例如 { "page": { ... }, "form": { ... }, "env": { ... } }' };
  }
  const obj = raw as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const ns of NAMESPACES) {
    const v = obj[ns];
    values[ns] = v !== null && typeof v === 'object' ? v : {};
  }
  return { ok: true, values };
}

/** 跑一遍完整链路：parse → compile → analyze → createContext → evaluateSync，任何一步失败都转成可展示的数据 */
export function runExpression(input: RunInput, registryOverride?: FunctionRegistrySnapshot): RunOutcome {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const base: RunOutcome = {
    source: input.source,
    profile: input.profile,
    expectedTypeLabel: input.expectedTypeLabel,
    contextError: null,
    parseOk: false,
    parseDiagnostics: [],
    ast: null,
    compileSuccess: false,
    compileDiagnostics: [],
    cacheHit: null,
    artifact: null,
    analysis: null,
    evaluate: { status: 'skipped', reason: '尚未执行' },
    stats: null,
    elapsedMs: 0,
  };

  const parsedCtx = parseContext(input.contextText);
  if (!parsedCtx.ok) {
    return { ...base, contextError: parsedCtx.message, elapsedMs: Math.round((now() - started) * 100) / 100 };
  }

  const registry = registryOverride ?? getRegistry();
  const allowedProperties = NAMESPACES.map((ns) => ({
    namespace: ns,
    pathPattern: '**',
    access: 'read' as const,
  }));
  const policy = {
    tenantId: TENANT_ID,
    policyVersion: POLICY_VERSION,
    userId: 'playground',
    permissions: [] as string[],
    allowedNamespaces: [...NAMESPACES],
    allowedFunctions: registry.definitions.map((d) => d.name),
    allowedProperties,
    maxExecutionTime: 50,
  };

  let scope: ReturnType<typeof snapshotProvider>;
  let engine: ReturnType<typeof createExpressionEngine>;
  try {
    scope = snapshotProvider({
      values: parsedCtx.values,
      versions: { page: 1, form: 1, env: 1 },
    });
    engine = createExpressionEngine({ languageVersion: '1.0', registry, policy, scope });
  } catch (err) {
    return {
      ...base,
      contextError: `上下文装配失败：${(err as Error).message}`,
      elapsedMs: Math.round((now() - started) * 100) / 100,
    };
  }

  const source = input.source;

  // 1. parse：只做词法 + 语法
  const parsed = engine.parse(source);

  // 2. compile：lex → parse → analyze → 产物装配
  const compileOptions: CompileOptions = input.expectedType
    ? { profile: input.profile, expectedType: input.expectedType }
    : { profile: input.profile };
  const compiled = engine.compile(source, compileOptions);

  // 3. analyze：只要静态结论不要产物
  const analysis = engine.analyze(source, compileOptions);

  let artifact: ArtifactView | null = null;
  if (compiled.artifact) {
    const a = compiled.artifact;
    artifact = {
      expressionId: a.expressionId,
      profile: a.profile,
      pure: a.pure,
      sourceHash: a.sourceHash,
      inferredType: a.inferredType,
      nodeCount: countNodes(a.ast),
      dependencies: a.dependencies,
      requiredCapabilities: [...a.requiredCapabilities],
      purityReasons: [...a.purityReasons].map(String),
    };
  }

  let evaluate: EvaluateView = { status: 'skipped', reason: '编译未通过，未进入执行阶段' };
  let stats: Record<string, unknown> | null = null;

  if (compiled.success && compiled.artifact) {
    const grant: CapabilityGrant = {
      subjectId: 'playground-user',
      tenantId: TENANT_ID,
      profile: input.profile,
      namespaces: [...NAMESPACES],
      functions: registry.definitions.map((d) => d.name),
      capabilities: [],
      propertyRules: allowedProperties,
      policyVersion: POLICY_VERSION,
    };

    const ctxResult = engine.createContext({
      profile: input.profile,
      grant,
      scope,
      expression: compiled.artifact,
      traceId: 'playground-trace',
      tenantId: TENANT_ID,
    });

    if (!ctxResult.ok) {
      evaluate = { status: 'context-error', error: toErrorView(ctxResult.error) };
    } else {
      const outcome = engine.evaluateSync(compiled.artifact, ctxResult.value);
      if (outcome.ok) {
        evaluate = { status: 'ok', value: outcome.value };
      } else {
        evaluate = { status: 'error', error: toErrorView(outcome.error) };
      }
      try {
        stats = ctxResult.value.budget.snapshot() as unknown as Record<string, unknown>;
      } catch {
        stats = null;
      }
    }
  }

  return {
    source,
    profile: input.profile,
    expectedTypeLabel: input.expectedTypeLabel,
    contextError: null,
    parseOk: parsed.ast !== null,
    parseDiagnostics: parsed.diagnostics.map(toDiagnosticView),
    ast: parsed.ast,
    compileSuccess: compiled.success,
    compileDiagnostics: compiled.diagnostics.map(toDiagnosticView),
    cacheHit: compiled.cacheHit && compiled.cacheHit !== 'none' ? compiled.cacheHit : null,
    artifact,
    analysis: {
      inferredType: analysis.inferredType,
      pure: analysis.pure,
      namespaces: [...analysis.namespaces],
      requiredCapabilities: [...analysis.requiredCapabilities],
      dependencies: analysis.dependencies,
      estimatedCost: analysis.estimatedCost,
    },
    evaluate,
    stats,
    elapsedMs: Math.round((now() - started) * 100) / 100,
  };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
