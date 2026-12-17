/**
 * @lowcode-expr/adapter 公共导出面（§15：平台上下文适配，尽量不依赖 Vue）。
 * 第二阶段交付 page/component/event/api/form/dependency/config/functions 八面；
 * 第三阶段批 3 增增量调度器（dependency/scheduler）。
 */
export { assembleScopeSnapshot, assertNamespaceRegistration } from './page/context';
export type { ContextLayer, ContextLayerLevel, AssembleScopeOptions } from './page/context';
export { compileBinding, evaluateBinding } from './component/binding';
export type { ComponentExpressionBinding, BindingExecutionInput } from './component/binding';
export type { AdapterExecutionInput } from './execution';
export { compileCondition, evaluateCondition, createFlowBudget } from './event/condition';
export type { FlowBudget, FlowBudgetOptions, FlowBudgetSnapshot } from './event/condition';
export { compileApiMapping, evaluateApiMapping } from './api/mapping';
export type { ApiMappingKind, ApiMappingDefinition } from './api/mapping';
export { compileFieldRule, evaluateFieldRule, validatorExpectedType, FIELD_KIND_PROFILE } from './form/field';
export type { FormFieldKind, FormFieldRule } from './form/field';
export { createDependencyGraph } from './dependency/graph';
export type { PlatformDependencyGraph, DataPath } from './dependency/graph';
export { createIncrementalScheduler } from './dependency/scheduler';
export type { IncrementalScheduler, SchedulerOptions, RecomputeOutcome, PropagationReport } from './dependency/scheduler';
export { createDebugSnapshotService } from './debug/snapshot';
export type {
  DebugSnapshotService, DebugSnapshotOptions, RedactionPolicy, SnapshotCaptureInput, SnapshotAccessAuditRow,
} from './debug/snapshot';
export {
  validateExpressionDefinition, isDefinitionStale, planModeMigration, DEFINITION_STATUSES,
} from './config/definition';
export type { ExpressionDefinition, ExpressionDefinitionStatus, LegacyModeDefinition, ModeMigrationReport } from './config/definition';
export { createExpressionStore } from './config/store';
export type {
  ExpressionStore, ExpressionDefinitionRow, ExpressionRevisionRow, ExpressionFunctionRow,
  ExpressionFunctionRevisionRow, ExpressionDependencyRow, ExpressionExecutionAuditRow, ExpressionDebugSnapshotRow,
} from './config/store';
export {
  diffSourceLines, diffDefinitionFields, diffRevisionRows, restoreDefinitionFromRevision,
} from './config/history';
export type { RevisionDiff, RevisionDiffLine, RevisionFieldChange, RevisionLike } from './config/history';
export {
  createBusinessActionRegistry, createFunctionGovernance, compareFunctionVersions, DEFINITION_STATUS_PROJECTION,
} from './functions/governance';
export {
  toExecutionAuditRow, createExecutionAuditSink, createAuditRetention,
} from './audit/executionAudit';
export type {
  ExecutionAuditEntryLike, ExecutionAuditSink, AuditRetentionOptions, AuditRetention,
} from './audit/executionAudit';
export {
  parseLanguageVersion, compareLanguageVersions, classifyLanguageUpgrade,
} from './migration/languageVersion';
export type { LanguageVersionParts, LanguageUpgradeKind } from './migration/languageVersion';
export { planLanguageMigration, applyLanguageMigration } from './migration/languageMigration';
export type {
  LanguageMigrationStatus, RegressionExpectation, MigrationRegressionCase, MigrationRegressionResult,
  LanguageMigrationEntry, LanguageMigrationSummary, LanguageMigrationReport, LanguageMigrationTarget,
  LanguageMigrationRequest, LanguageMigrationApplyOptions, LanguageMigrationApplyResult,
} from './migration/languageMigration';
export type {
  ActionCapability, BusinessActionDefinition, BusinessActionContext, BusinessActionRegistry,
  PublishState, PublishAuditEntry, PublishStateChangeEvent, FunctionPublishRecord, FunctionGovernance,
} from './functions/governance';