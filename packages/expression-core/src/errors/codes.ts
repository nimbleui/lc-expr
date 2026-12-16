/**
 * 错误码全集与逐码元数据（§13.2 / 附录 E，F-80 版冻结表）。
 * 本文件是附录 E 表格的机器可读转写：码集合（53 项）、每码允许的阶段集合、
 * retryable、诊断 span 归属（第 5 列，取值域 = DiagSpanOwner）。
 * 三向一致（union ↔ 本表行 ↔ 用例覆盖）由 testkit 的 T2-ERRCODE-01 对账。
 */

/** §13.2：管线阶段全集（八值）。 */
export type PipelinePhase =
  | 'lex' | 'parse' | 'semantic' | 'type' | 'security' | 'artifact' | 'execute' | 'function';

/** §13.2 规则 5：Diagnostic.phase 只能是六个编译期取值；execute/function 走 ExpressionError。 */
export type DiagnosticPhase = 'lex' | 'parse' | 'semantic' | 'type' | 'security' | 'artifact';

/** §13.2：错误码全集共 53 项（附录 E）。 */
export type ExpressionErrorCode =
  // 词法（§4.2）
  | 'LEX_UNEXPECTED_CHARACTER' | 'LEX_UNTERMINATED_STRING' | 'LEX_INVALID_NUMBER'
  | 'LEX_RESERVED_WORD' | 'LEX_INVALID_ESCAPE' | 'LEX_TOKEN_LIMIT'
  // 语法（§4.3）
  | 'PARSE_UNEXPECTED_TOKEN' | 'PARSE_EXPECTED_TOKEN' | 'PARSE_NULLISH_LOGICAL_MIX'
  | 'PARSE_DEPTH_LIMIT' | 'PIPE_STAGE_INVALID'
  // 语义（§5.4 / §6.5 / §8.1 / §8.3）
  | 'SEM_UNKNOWN_IDENTIFIER' | 'SEM_UNKNOWN_NAMESPACE' | 'SEM_UNKNOWN_VARIABLE'
  | 'SEM_RESERVED_NAME'
  | 'SEM_AMBIGUOUS_BINDING' | 'SEM_IMPRECISE_LITERAL' | 'SEM_SOURCE_TOO_LARGE'
  | 'DEPENDENCY_CYCLE'
  // 留白规则（§1.3，跨阶段）
  | 'UNSPECIFIED_SEMANTICS'
  // 类型与算术（附录 A）
  | 'TYPE_MISMATCH' | 'TYPE_OPERATOR_ERROR' | 'NUMERIC_OVERFLOW' | 'DIVISION_BY_ZERO'
  // Profile 与产物（§3.4 / §4.4.2 / §4.5.1）
  | 'PROFILE_NOT_ALLOWED' | 'PROFILE_MISMATCH' | 'ARTIFACT_INVALID' | 'VERSION_MISMATCH'
  // 函数与注册（§6.2 / §6.5 / §7.3）
  | 'UNKNOWN_FUNCTION' | 'FUNCTION_VERSION_MISMATCH' | 'INVALID_ARGUMENT'
  | 'REGISTRY_INVALID' | 'LAMBDA_NOT_ALLOWED' | 'LAMBDA_ARITY_MISMATCH'
  | 'LAMBDA_INVOCATION_LIMIT' | 'PATTERN_DENIED' | 'PATTERN_TOO_COMPLEX'
  | 'ASYNC_NOT_ALLOWED' | 'ASYNC_BUDGET_EXCEEDED'
  // 安全与授权（§7.2 / §7.5.1）
  | 'UNSAFE_PROPERTY' | 'INVALID_EXPRESSION_VALUE' | 'ACCESS_DENIED' | 'CONTEXT_INVALID'
  // 运行时上下文与资源（§5.2 / §5.4 / §7.6.1）
  | 'CONTEXT_UNSTABLE' | 'CONTEXT_TOO_LARGE' | 'EXECUTION_LIMIT' | 'TIMEOUT' | 'CANCELLED'
  | 'WORKER_PROTOCOL_MISMATCH' | 'WORKER_UNAVAILABLE' | 'WORKER_RESULT_TOO_LARGE'
  | 'RUNTIME_ERROR' | 'ENGINE_DISPOSED';

/**
 * §13.2：诊断 span 的归属取值域（F-78）。选择判据是 §13.2 规则 9 的六级阶梯；
 * 逐码取值落在附录 E 第 5 列（本文件 ERROR_META.span）。
 */
export type DiagSpanOwner =
  | 'none' | 'token' | 'whole' | 'node' | 'property'
  | 'stage' | 'badOperand' | 'right' | 'callee' | 'argument';

/**
 * 单个错误码的逐码元数据，即附录 E 表格里的一行（F-80 版冻结表的机器可读转写）。
 * 三个字段分别对应附录 E 的第 2、4、5 列：第 1 列（错误码）是 `ERROR_META` 的键、
 * 第 3 列（触发点章节）只有文档正文、无代码载体。键集合与 `ExpressionErrorCode` 的双向差集
 * 由映射类型加 T2-ERRCODE-01 兜住；本类型自身不判"某码能否出现在某阶段"，见 phases 行。
 */
export interface ErrorMeta {
  /**
   * 该码允许出现的阶段集合（附录 E「阶段」列）；单个错误的 phase 恒为其中单一取值。
   * 集合长度 >1 的七枚里，含编译期取值又含 execute 的六枚就是 §13.2 规则 8 的跨通道码
   * （UNSPECIFIED_SEMANTICS、ASYNC_NOT_ALLOWED、UNSAFE_PROPERTY、ENGINE_DISPOSED、
   * NUMERIC_OVERFLOW、DIVISION_BY_ZERO）：同一次失败只走一条通道，判据是「编译期能否由 §9.2
   * 拿到判定所需类型信息」，因此本字段既不是「两通道各出一条」的许可，也不参与通道选择。
   * INVALID_EXPRESSION_VALUE 的两个取值（execute / function）都是运行期阶段，不计入该六枚。
   * Core 运行期不按本字段拦截（越界由 T2-ERRCODE-01 与逐码用例判），它同时是 §14.2 门禁 1
   * 三向一致里「表行」的那一列。
   */
  readonly phases: readonly PipelinePhase[];
  /**
   * 附录 E 第 4 列：该码是否值得重试。全集只有 9 枚为 true（LAMBDA_INVOCATION_LIMIT、
   * PATTERN_TOO_COMPLEX、ASYNC_BUDGET_EXCEEDED、CONTEXT_UNSTABLE、CONTEXT_TOO_LARGE、
   * EXECUTION_LIMIT、TIMEOUT、CANCELLED、WORKER_UNAVAILABLE），共同点是「失败原因是本轮额度/对端状态，
   * 收紧或换轮后可能成立」；语法、类型、授权类一律 false——重试只会重复同一结论。
   * 消费方是 makeError（唯一读取处，写入 ExpressionError.retryable）：调用点**不得**按分支覆盖它，
   * 否则同一码在四端给出不同重试行为，§18.5 的逐字段比对与宿主的重试队列都会分叉。
   */
  readonly retryable: boolean;
  /**
   * 附录 E 第 5 列：该码允许的诊断 span **归属集合**（取值域 = 上方的 DiagSpanOwner，
   * 选择判据是 §13.2 规则 9 的六级阶梯）。数组不是候选清单而是运行期开关：`makeDiagnostic`
   * 与 `makeError` 都只在 `span.includes('none')` 为假时保留调用方给的区间——含 'none' 的码
   * 即使传了区间也整枚省略。这是 phases / retryable / span 三列里唯一被运行期强制的一列。
   * 由上一条得到两个实现后果：`makeError` / `makeDiagnostic` 这两道收口不会为含 'none' 的码挂区间，
   * 但解释器另有直接覆写 `e.span` 的通道（§6.5 规则 6 把体内错误改指箭头体、模式串错误改指实参），
   * 于是"源码入口取 node、源码外入口取 none"的选择实际由调用点决定，本列只否决不指派；
   * 区间内容本身也不由本表校验，归属是否正确属语义面、由附录 G.4 的 T2-SPAN-01 与逐码用例判
   * （死成员同样在那儿判）。
   * 第二个取值是"该码也可能从源码之外的入口触发"的退化形，按阶梯第 1 级处理（附录 E 表头口径）。
   */
  readonly span: readonly DiagSpanOwner[];
}

/**
 * 附录 E 逐行转写。行集合与 ExpressionErrorCode 的双向差集为空由 T2-ERRCODE-01 机器判。
 * 该对账在类型层已先成立一半：ERROR_META 的类型是 `[K in ExpressionErrorCode]: ErrorMeta` 映射类型，
 * 少一行 / 码名拼错 → 属性缺失编译错误，多一行 → 键不在 union 内，因此「表跑在码前面」不可能静默发生；
 * 反向的 union 增码而漏行同样不可能（映射类型要求逐码给值）。剩下的只是**逐列取值**是否与附录一致，
 * 那属语义面、由用例对账（含 phases 是否落在 PipelinePhase、span 是否落在 DiagSpanOwner）。
 * 运行时读取点只有两处（errors/diagnostic.ts 的 makeDiagnostic / makeError 取 span 归属与 retryable），
 * phases 列在 Core 内不做强校验，属测试面判据；本表按附录 E 行序书写，顺序本身无语义。
 */
export const ERROR_META: { readonly [K in ExpressionErrorCode]: ErrorMeta } = {
  LEX_UNEXPECTED_CHARACTER:   { phases: ['lex'], retryable: false, span: ['token'] },
  LEX_UNTERMINATED_STRING:    { phases: ['lex'], retryable: false, span: ['token'] },
  LEX_INVALID_NUMBER:         { phases: ['lex'], retryable: false, span: ['token'] },
  LEX_RESERVED_WORD:          { phases: ['lex'], retryable: false, span: ['token'] },
  LEX_INVALID_ESCAPE:         { phases: ['lex'], retryable: false, span: ['token'] },
  LEX_TOKEN_LIMIT:            { phases: ['lex'], retryable: false, span: ['token'] },
  PARSE_UNEXPECTED_TOKEN:     { phases: ['parse'], retryable: false, span: ['token'] },
  PARSE_EXPECTED_TOKEN:       { phases: ['parse'], retryable: false, span: ['token'] },
  PARSE_NULLISH_LOGICAL_MIX:  { phases: ['parse'], retryable: false, span: ['node'] },
  PARSE_DEPTH_LIMIT:          { phases: ['parse'], retryable: false, span: ['whole'] },
  PIPE_STAGE_INVALID:         { phases: ['parse'], retryable: false, span: ['stage'] },
  SEM_UNKNOWN_IDENTIFIER:     { phases: ['semantic'], retryable: false, span: ['node'] },
  SEM_UNKNOWN_NAMESPACE:      { phases: ['semantic'], retryable: false, span: ['property'] },
  SEM_UNKNOWN_VARIABLE:       { phases: ['semantic'], retryable: false, span: ['property'] },
  SEM_RESERVED_NAME:          { phases: ['semantic'], retryable: false, span: ['node', 'none'] },
  SEM_AMBIGUOUS_BINDING:      { phases: ['semantic'], retryable: false, span: ['node'] },
  SEM_IMPRECISE_LITERAL:      { phases: ['semantic'], retryable: false, span: ['node'] },
  SEM_SOURCE_TOO_LARGE:       { phases: ['semantic'], retryable: false, span: ['whole'] },
  DEPENDENCY_CYCLE:           { phases: ['semantic'], retryable: false, span: ['none'] },
  UNSPECIFIED_SEMANTICS:      { phases: ['semantic', 'type', 'execute'], retryable: false, span: ['node'] },
  TYPE_MISMATCH:              { phases: ['type'], retryable: false, span: ['badOperand'] },
  TYPE_OPERATOR_ERROR:        { phases: ['type'], retryable: false, span: ['node'] },
  NUMERIC_OVERFLOW:           { phases: ['type', 'execute'], retryable: false, span: ['badOperand'] },
  DIVISION_BY_ZERO:           { phases: ['type', 'execute'], retryable: false, span: ['right'] },
  PROFILE_NOT_ALLOWED:        { phases: ['security'], retryable: false, span: ['node'] },
  PROFILE_MISMATCH:           { phases: ['artifact'], retryable: false, span: ['none'] },
  ARTIFACT_INVALID:           { phases: ['artifact'], retryable: false, span: ['none'] },
  VERSION_MISMATCH:           { phases: ['artifact'], retryable: false, span: ['none'] },
  UNKNOWN_FUNCTION:           { phases: ['semantic'], retryable: false, span: ['callee'] },
  FUNCTION_VERSION_MISMATCH:  { phases: ['function'], retryable: false, span: ['callee'] },
  INVALID_ARGUMENT:           { phases: ['function'], retryable: false, span: ['argument'] },
  REGISTRY_INVALID:           { phases: ['semantic'], retryable: false, span: ['node', 'none'] },
  LAMBDA_NOT_ALLOWED:         { phases: ['semantic'], retryable: false, span: ['node'] },
  LAMBDA_ARITY_MISMATCH:      { phases: ['semantic'], retryable: false, span: ['argument'] },
  LAMBDA_INVOCATION_LIMIT:    { phases: ['function'], retryable: true, span: ['node'] },
  PATTERN_DENIED:             { phases: ['security'], retryable: false, span: ['argument'] },
  PATTERN_TOO_COMPLEX:        { phases: ['security'], retryable: true, span: ['argument'] },
  ASYNC_NOT_ALLOWED:          { phases: ['semantic', 'execute'], retryable: false, span: ['node'] },
  ASYNC_BUDGET_EXCEEDED:      { phases: ['execute'], retryable: true, span: ['node'] },
  UNSAFE_PROPERTY:            { phases: ['security', 'execute'], retryable: false, span: ['property'] },
  INVALID_EXPRESSION_VALUE:   { phases: ['execute', 'function'], retryable: false, span: ['node', 'none'] },
  ACCESS_DENIED:              { phases: ['security'], retryable: false, span: ['property'] },
  CONTEXT_INVALID:            { phases: ['execute'], retryable: false, span: ['none'] },
  CONTEXT_UNSTABLE:           { phases: ['execute'], retryable: true, span: ['none'] },
  CONTEXT_TOO_LARGE:          { phases: ['execute'], retryable: true, span: ['none'] },
  EXECUTION_LIMIT:            { phases: ['execute'], retryable: true, span: ['node'] },
  TIMEOUT:                    { phases: ['execute'], retryable: true, span: ['whole'] },
  CANCELLED:                  { phases: ['execute'], retryable: true, span: ['whole'] },
  WORKER_PROTOCOL_MISMATCH:   { phases: ['artifact'], retryable: false, span: ['none'] },
  WORKER_UNAVAILABLE:         { phases: ['execute'], retryable: true, span: ['none'] },
  WORKER_RESULT_TOO_LARGE:    { phases: ['execute'], retryable: false, span: ['none'] },
  RUNTIME_ERROR:              { phases: ['execute'], retryable: false, span: ['node', 'whole'] },
  ENGINE_DISPOSED:            { phases: ['artifact', 'execute'], retryable: false, span: ['none'] },
};

/**
 * 码全集的运行时投影（§13.2 规则 6「错误码必须可达」与附录 G.4 T2-ERRCODE-01 的枚举输入）。
 * 刻意由 Object.keys(ERROR_META) 派生而不是再手抄一份名单：抄第二遍就等于造出第三个码集合，
 * union ↔ ERROR_META ↔ ALL_ERROR_CODES 的一致性会在某次只改一处的提交里静默分叉。
 * 顺序 = ERROR_META 的字面量书写顺序 = 附录 E 的行序（JS 对非数字键保插入序），
 * 但用例不得依赖该顺序，只判集合与逐码取值。
 * 经 index.ts 对外导出，供平台侧做码路由（告警分级、重试白名单）与文档站的码表渲染。
 * 现状说明：类型是可变数组且未 Object.freeze，改写会污染模块级单例（Node 的模块缓存语义），
 * 消费方需要只读集合时自行拷贝或冻结。取值恒为 53 枚，长度对账由 T2-ERRCODE-01 承担，本模块不自查。
 */
export const ALL_ERROR_CODES = Object.keys(ERROR_META) as ExpressionErrorCode[];