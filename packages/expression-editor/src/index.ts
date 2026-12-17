/**
 * @lowcode-expr/editor 公共导出面（§15：expression-editor 包）。
 *
 * 模块布局与 §15 对齐：editor/（高亮、面板、预览、调试、Monaco 适配、条件构建器）、
 * completion/、diagnostics/、hover/、formatter/、vue/（框架无关控制器）。
 * 本包不依赖 Vue / DOM / monaco-editor 运行时（ADR-0005）。
 */
export { createExpressionEditor } from './service';

export type {
  AstViewNode,
  CompletionContextKind,
  CompletionItem,
  CompletionKind,
  CompletionList,
  ConditionBuildResult,
  ConditionComparison,
  ConditionGroup,
  ConditionOperator,
  ConditionSpec,
  DebugView,
  DependencyAnalysis,
  DependencyItem,
  EditorDiagnostic,
  EditorPosition,
  EditorRange,
  ExpressionEditor,
  ExpressionEditorOptions,
  FormatResult,
  FunctionItem,
  FunctionParamItem,
  HighlightKind,
  HighlightToken,
  HoverInfo,
  HoverKind,
  PreviewInput,
  PreviewResult,
  PreviewStatus,
  TraceViewLine,
  VariableItem,
} from './types';

export {
  clampOffset,
  collectComments,
  dependencyPathText,
  fullRange,
  offsetToPosition,
  positionToOffset,
  rangeFromOffsets,
  rangeFromSpan,
  wordPrefixAt,
} from './editor/source';
export type { CommentToken } from './editor/source';

export { formatTypeRef, functionSignature, propertiesOfType, propertyOfType, schemaTypeAtPath } from './editor/typeText';
export type { PropertyEntry } from './editor/typeText';

export { highlightSource } from './editor/highlight';
export { completeAt } from './completion/completion';
export { hoverAt } from './hover/hover';
export { formatSource } from './formatter/formatter';
export { diagnoseSource, hasErrorDiagnostic, mapDiagnostics, phaseLabel, toEditorDiagnostic } from './diagnostics/diagnostics';
export { analyzeDependencies, buildFunctionItems, buildVariableItems, groupFunctionsByCategory } from './editor/panels';
export { DEFAULT_PREVIEW_TRACE_ID, runPreview } from './editor/preview';
export { buildAstView, buildDebugView, summarizeNode, traceEventLine } from './editor/debug';
export { buildConditionExpression, conditionSpecToSource } from './editor/conditionBuilder';

export { HIGHLIGHT_TOKEN_NAME, createMonarchGrammar, registerMonacoExpressionLanguage } from './editor/monaco';
export type {
  MonarchAction,
  MonarchGrammar,
  MonarchRule,
  MonacoBindingOptions,
  MonacoCompletionItemLike,
  MonacoCompletionProviderLike,
  MonacoDisposable,
  MonacoEditorBinding,
  MonacoFormattingProviderLike,
  MonacoHoverLike,
  MonacoHoverProviderLike,
  MonacoLike,
  MonacoMarkerLike,
  MonacoModelLike,
  MonacoPositionLike,
  MonacoRangeLike,
} from './editor/monaco';

export { createExpressionEditorController } from './vue/controller';
export type { ExpressionEditorController, ExpressionEditorControllerState } from './vue/controller';
