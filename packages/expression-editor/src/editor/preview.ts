/**
 * 执行预览（§12.1「执行预览：使用模拟上下文」）。
 *
 * 走与运行时完全相同的四步链路：engine.compile → engine.createContext → engine.evaluateSync →
 * 取 ctx.trace / stats。不复制求值器、不绕过 Capability 与预算：预览用的 grant / scope 必须由宿主显式传入
 * （fail-closed，编辑器不内置"全权预览 grant"）。编译失败与上下文构造失败分别归入独立状态，便于面板区分展示。
 */
import type { ExpressionEngine, ExpressionProfile, TypeRef } from '@lowcode-expr/core';
import type { PreviewInput, PreviewResult } from '../types';
import { mapDiagnostics } from '../diagnostics/diagnostics';

/** 默认 traceId：编辑器预览不是真实交互链，固定关联键即可（traceId 只作日志关联，不要求全局唯一）。 */
export const DEFAULT_PREVIEW_TRACE_ID = 'editor-preview';

/**
 * 执行一次预览求值。
 * @param engine 宿主引擎（与编辑器共用同一 policy / registry / scope）
 * @param source 表达式源码
 * @param opts profile 与可选 expectedType / expressionId
 * @param input 模拟上下文：grant（授权快照）+ scope（上下文数据）+ 可选 traceId / tenantId
 */
export function runPreview(
  engine: ExpressionEngine,
  source: string,
  opts: { profile: ExpressionProfile; expectedType?: TypeRef; expressionId?: string },
  input: PreviewInput,
): PreviewResult {
  const compiled = engine.compile(source, {
    profile: opts.profile,
    ...(opts.expectedType !== undefined ? { expectedType: opts.expectedType } : {}),
    ...(opts.expressionId !== undefined ? { expressionId: opts.expressionId } : {}),
  });
  const diagnostics = mapDiagnostics(compiled.diagnostics);
  if (!compiled.success || compiled.artifact === null) {
    return { status: 'compile-error', diagnostics };
  }
  const ctxResult = engine.createContext({
    profile: opts.profile,
    grant: input.grant,
    scope: input.scope,
    expression: compiled.artifact,
    traceId: input.traceId ?? DEFAULT_PREVIEW_TRACE_ID,
    tenantId: input.tenantId ?? input.grant.tenantId,
  });
  if (!ctxResult.ok) {
    return { status: 'context-error', diagnostics, error: ctxResult.error };
  }
  const ctx = ctxResult.value;
  const result = engine.evaluateSync(compiled.artifact, ctx);
  const trace = ctx.trace;
  const stats = trace ? trace.stats : ctx.budget.snapshot();
  const base: PreviewResult = {
    status: result.ok ? 'ok' : 'runtime-error',
    diagnostics,
    ...(trace !== undefined ? { trace } : {}),
    stats,
  };
  if (result.ok) base.value = result.value;
  else base.error = result.error;
  return base;
}
