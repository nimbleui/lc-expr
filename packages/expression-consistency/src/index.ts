/**
 * @lowcode-expr/consistency 公共导出面（§18.5 四端一致性差分矩阵 / 附录 G.3 T3）。
 * 该包是 CI/对账 harness：依赖 node:vm 等 Node 内置能力承载浏览器沙箱腿，
 * 不进入 `@lowcode-expr/core` 的运行时依赖树（§15 只约束 Core）。
 */
export { ALL_DIFF_FIELDS } from './types';
export type {
  DifferentialFinding, DifferentialLeg, DifferentialReport, DifferentialVector, DiffField,
  LegSummary, MatrixOptions, NormalizedDiagnostic, NormalizedError, NormalizedOutcome, OutcomeKind,
} from './types';
export {
  diffOutcomes, isExpressionError, outcomeText, projectDiagnostic, projectDiagnostics,
  projectError, stableStringify, valueText,
} from './normalize';
export type { DiagnosticLike, ErrorLike, OutcomeDiff } from './normalize';
export { formatReport, runDifferentialMatrix } from './matrix';
export {
  VECTOR_LANGUAGE_VERSION, VECTOR_NAMESPACES, VECTOR_TENANT_ID, buildVectorGrant,
  buildVectorPolicy, buildVectorScope,
} from './legs/shared';
export { createCoreLeg } from './legs/coreLeg';
export type { CoreLeg, CoreLegOptions } from './legs/coreLeg';
export { createServerLeg } from './legs/serverLeg';
export type { ServerLeg, ServerLegOptions } from './legs/serverLeg';
export { createWorkerLeg } from './legs/workerLeg';
export type { WorkerLeg, WorkerLegOptions } from './legs/workerLeg';
export { createBrowserLeg, defaultCoreEntry, defaultFunctionsEntry } from './legs/browserLeg';
export type { BrowserLeg, BrowserLegOptions, BrowserSandboxInfo } from './legs/browserLeg';
