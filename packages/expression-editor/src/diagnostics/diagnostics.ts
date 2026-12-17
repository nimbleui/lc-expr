/**
 * 实时校验与诊断映射（§12.1「实时校验：输入时解析和检查」「错误定位：精确到源码位置」）。
 *
 * 诊断语义完全复用 engine.validate（与 compile 同一条判据链，§5.3）：本层只做两件事——
 * ① 把 Core Diagnostic 投影为带统一区间的 EditorDiagnostic；② 保留 code / phase / severity /
 * params / expected / actual 全量结构化字段，供编辑器按码分类与快速定位。
 * span 缺失（归属 none 的码）映射为 range: null，不伪造零宽区间。
 */
import type { Diagnostic, DiagnosticPhase, ExpressionEngine, ExpressionProfile, TypeRef } from '@lowcode-expr/core';
import type { EditorDiagnostic } from '../types';
import { rangeFromSpan } from '../editor/source';

/** 单条 Core Diagnostic → 编辑器诊断（区间由 span 直接换算，行列与 Core 同尺）。 */
export function toEditorDiagnostic(d: Diagnostic): EditorDiagnostic {
  const out: EditorDiagnostic = {
    code: d.code,
    severity: d.severity,
    phase: d.phase,
    message: d.message,
    range: d.span ? rangeFromSpan(d.span) : null,
  };
  if (d.params !== undefined) out.params = d.params;
  if (d.expected !== undefined) out.expected = d.expected;
  if (d.actual !== undefined) out.actual = d.actual;
  return out;
}

/** 批量映射（保持 Core 产出顺序，不排序不裁剪）。 */
export function mapDiagnostics(diagnostics: readonly Diagnostic[]): EditorDiagnostic[] {
  return diagnostics.map(toEditorDiagnostic);
}

/** 诊断集是否含 error 级项（success 的唯一判据，§5.3）。 */
export function hasErrorDiagnostic(diagnostics: readonly EditorDiagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}

/** 诊断阶段中文标签（面板展示用；不改写 Diagnostic.phase 原值）。 */
export function phaseLabel(phase: DiagnosticPhase): string {
  switch (phase) {
    case 'lex': return '词法';
    case 'parse': return '语法';
    case 'semantic': return '语义';
    case 'type': return '类型';
    case 'security': return '安全';
    case 'artifact': return '产物';
  }
}

/**
 * 对源码跑一次完整校验并映射诊断。
 * 选项透传：profile 必填；expectedType / expressionId 与 compile 同义（见 CompileOptions）。
 */
export function diagnoseSource(
  engine: ExpressionEngine,
  source: string,
  opts: { profile: ExpressionProfile; expectedType?: TypeRef; expressionId?: string },
): EditorDiagnostic[] {
  const validateOpts = {
    profile: opts.profile,
    stage: 'compile' as const,
    ...(opts.expectedType !== undefined ? { expectedType: opts.expectedType } : {}),
    ...(opts.expressionId !== undefined ? { expressionId: opts.expressionId } : {}),
  };
  return mapDiagnostics(engine.validate(source, validateOpts));
}
