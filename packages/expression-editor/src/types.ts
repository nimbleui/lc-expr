/**
 * @lowcode-expr/editor 公共类型面（§12 / §15）。
 *
 * 本包是纯 TypeScript 的编辑器服务层：不依赖 Vue、DOM 或 monaco-editor 运行时，
 * 所有能力都是「输入源码 + 偏移 → 结构化结果」的纯函数式方法，可同时在浏览器、Worker
 * 与 Node 测试里执行。Monaco 与 Vue 的接入放在宿主侧（见 editor/monaco.ts 与 vue/controller.ts），
 * 通过结构化接口注入，避免把编辑器框架版本绑进核心逻辑（ADR-0005）。
 */
import type {
  CapabilityGrant,
  DependencyDescriptor,
  Diagnostic,
  DiagnosticPhase,
  ExpressionEngine,
  ExpressionError,
  ExpressionErrorCode,
  ExpressionNode,
  ExpressionProfile,
  ExpressionValue,
  ExecutionStats,
  ExecutionTrace,
  FunctionDefinition,
  FunctionRegistrySnapshot,
  NodeKind,
  ScopeProvider,
  ScopeSnapshot,
  TraceEvent,
  TypeRef,
} from '@lowcode-expr/core';

/** 编辑器坐标：行号、列号均 1 起算，单位为 UTF-16 code unit（与 Core SourcePosition 同尺）。 */
export interface EditorPosition {
  line: number;
  column: number;
}

/**
 * 编辑器区间：同时带 0 起算偏移与 1 起算行列，endOffset 为排他位置。
 * 行列与偏移由同一份源码算出，调用方不需要在 Monaco 与 Core 之间做第二套换算。
 */
export interface EditorRange {
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** 语法高亮 token 的语义类别（§12.1 语法高亮：变量、函数、运算符和字符串）。 */
export type HighlightKind =
  | 'namespace' | 'function' | 'property' | 'variable'
  | 'keyword' | 'literal' | 'number' | 'string' | 'template'
  | 'operator' | 'punctuation' | 'comment' | 'invalid';

/** 一枚高亮 token：文本 + 类别 + 精确区间。 */
export interface HighlightToken {
  kind: HighlightKind;
  text: string;
  range: EditorRange;
}

/** 补全项类别（§12.1 智能补全：命名空间、变量和函数）。 */
export type CompletionKind = 'namespace' | 'property' | 'function' | 'keyword' | 'literal' | 'variable';

/** 一条补全建议。range 是替换当前标识符前缀的区间（不是零宽插入点）。 */
export interface CompletionItem {
  label: string;
  kind: CompletionKind;
  /** 展示在补全列表右侧的摘要：变量类型、函数签名或类别说明。 */
  detail: string;
  /** 展开后展示的文档（函数说明、Schema 路径等）。 */
  documentation?: string;
  insertText: string;
  /** 排序键：类别优先级 + 名称，保证同前缀下命名空间先于函数、函数先于关键字。 */
  sortText: string;
  range: EditorRange;
}

/** 补全触发上下文：general 一般标识符位、member 成员访问（`.`/`?.`）、pipe 管道阶段位、none 不补全（字符串/注释内）。 */
export type CompletionContextKind = 'general' | 'member' | 'pipe' | 'none';

/** 一次补全的完整结果。 */
export interface CompletionList {
  items: readonly CompletionItem[];
  /** 当前标识符前缀的替换区间；无前缀时为零宽插入点。 */
  range: EditorRange;
  context: CompletionContextKind;
}

/** hover 命中的对象类别。 */
export type HoverKind = 'function' | 'namespace' | 'property' | 'variable' | 'keyword' | 'literal' | 'operator' | 'type';

/** 悬浮提示结果（§12.1 悬浮提示 / 类型提示）。markdown 可直接交给 Monaco Hover 的 contents。 */
export interface HoverInfo {
  range: EditorRange;
  kind: HoverKind;
  title: string;
  /** 纯文本签名（函数为 `name(params): returns`，变量为 `path: type`）。 */
  signature: string;
  type?: string;
  description?: string;
  markdown: string;
}

/** 编辑器诊断（§12.1 实时校验 / 错误定位）：在 Core Diagnostic 之上补统一区间与稳定字段。 */
export interface EditorDiagnostic {
  code: ExpressionErrorCode;
  severity: 'error' | 'warning' | 'hint';
  phase: DiagnosticPhase;
  message: string;
  /** span 缺失（归属 none 的码）时为 null，由宿主决定展示位置。 */
  range: EditorRange | null;
  params?: Readonly<Record<string, string | number | boolean>>;
  expected?: TypeRef;
  actual?: TypeRef;
}

/** 变量面板条目（§12.1 变量面板）：Schema 展开后的扁平路径列表。 */
export interface VariableItem {
  /** 完整路径，如 `page.user.age`。 */
  path: string;
  namespace: string;
  name: string;
  type: string;
  typeRef: TypeRef;
  optional: boolean;
  readonly: boolean;
  depth: number;
  hasChildren: boolean;
}

/** 函数面板里的形参展示项。 */
export interface FunctionParamItem {
  name: string;
  type: string;
  required: boolean;
  nullable: boolean;
  patternPolicy?: 'literal' | 'glob';
}

/** 函数面板条目（§12.1 函数面板）：当前 Profile 可用的注册函数元数据。 */
export interface FunctionItem {
  name: string;
  version: string;
  signature: string;
  description: string;
  category: string;
  pure: boolean;
  async: boolean;
  trust: string;
  params: readonly FunctionParamItem[];
  returns: string;
  allowedProfiles: readonly ExpressionProfile[];
  requiredCapabilities: readonly string[];
}

/** 依赖面板条目（§12.1 依赖分析）。 */
export interface DependencyItem {
  namespace: string;
  path: readonly (string | number)[];
  pathText: string;
  dynamic: boolean;
}

/** 依赖分析结果：静态依赖、命名空间、能力标签、推断类型、纯度与成本。 */
export interface DependencyAnalysis {
  /** 诊断中无 error（依赖结论可用）。 */
  ok: boolean;
  items: readonly DependencyItem[];
  namespaces: readonly string[];
  requiredCapabilities: readonly string[];
  inferredType: string;
  inferredTypeRef: TypeRef;
  pure: boolean;
  estimatedCost: { steps: number; functionCost: number; callbacks: number };
  diagnostics: readonly EditorDiagnostic[];
}

/** 格式化结果（§12.1 格式化）：解析失败时原样返回并携带诊断。 */
export interface FormatResult {
  formatted: string;
  changed: boolean;
  diagnostics: readonly Diagnostic[];
}

/** 执行预览入参（§12.1 执行预览：使用模拟上下文）。授权快照与上下文由宿主显式提供，不设默认放行。 */
export interface PreviewInput {
  grant: CapabilityGrant;
  scope: ScopeProvider | ScopeSnapshot;
  traceId?: string;
  tenantId?: string;
}

/** 执行预览状态：编译失败 / 上下文构造失败 / 成功 / 运行期失败。 */
export type PreviewStatus = 'compile-error' | 'context-error' | 'ok' | 'runtime-error';

/** 执行预览结果：与 Core 同一编译与执行链路（不复制求值语义）。 */
export interface PreviewResult {
  status: PreviewStatus;
  diagnostics: readonly EditorDiagnostic[];
  value?: ExpressionValue;
  error?: ExpressionError;
  trace?: ExecutionTrace;
  stats?: ExecutionStats;
}

/** AST 调试视图节点（§12.1 调试模式：AST 与执行轨迹）。 */
export interface AstViewNode {
  id: string;
  kind: NodeKind;
  depth: number;
  /** 沿 childrenOf 子节点下标的路径（根为 '0'）。 */
  path: string;
  spanText: string;
  summary: string;
}

/** 执行轨迹的可读行。 */
export interface TraceViewLine {
  index: number;
  kind: TraceEvent['kind'];
  text: string;
}

/** 调试视图：AST 树 + 诊断 +（可选）执行轨迹。 */
export interface DebugView {
  ast: readonly AstViewNode[];
  astText: string;
  diagnostics: readonly EditorDiagnostic[];
  trace?: readonly TraceViewLine[];
  traceText?: string;
}

/** 可视化条件构建器支持的比较运算符（§12.2，与 DSL 二元运算符同集）。 */
export type ConditionOperator = '==' | '!=' | '===' | '!==' | '<' | '<=' | '>' | '>=';

/** 条件构建器的比较叶子：变量路径 + 运算符 + 标量常量。 */
export interface ConditionComparison {
  kind: 'comparison';
  /** 点分变量路径，如 `page.user.age`。 */
  path: string;
  operator: ConditionOperator;
  value: string | number | boolean | null;
}

/** 条件构建器的组合节点：and → `&&`，or → `||`。 */
export interface ConditionGroup {
  kind: 'group';
  combinator: 'and' | 'or';
  items: readonly ConditionSpec[];
}

export type ConditionSpec = ConditionComparison | ConditionGroup;

/** 条件构建结果：生成的源码 + 同一解析链路产出的 AST 与诊断。 */
export interface ConditionBuildResult {
  source: string;
  ast: ExpressionNode | null;
  diagnostics: readonly EditorDiagnostic[];
  success: boolean;
}

/** 编辑器服务装配选项。engine 必传——编辑器复用宿主同一套 policy / registry / scope，不另造一套。 */
export interface ExpressionEditorOptions {
  engine: ExpressionEngine;
  /** 编辑档位，缺省 'pure-sync'；决定函数可见性、诊断口径与词法预算。 */
  profile?: ExpressionProfile;
  /** 结果约束（§11.1 / §11.4），透传给 validate / analyze / compile。 */
  expectedType?: TypeRef;
  /** 表达式标识，透传给编译与诊断（运行期错误归因用）。 */
  expressionId?: string;
  /** 补全返回条数上限，缺省 200；必须为正整数。 */
  maxCompletionItems?: number;
}

/** 编辑器服务（§12.1 十二项能力的统一出口）。 */
export interface ExpressionEditor {
  readonly profile: ExpressionProfile;
  readonly languageVersion: string;
  readonly namespaces: readonly string[];
  readonly registry: FunctionRegistrySnapshot;
  /** 语法高亮（含注释与语义类别）。 */
  highlight(source: string): readonly HighlightToken[];
  /** 实时校验：调用 engine.validate 并映射为带精确区间的编辑器诊断。 */
  diagnose(source: string): readonly EditorDiagnostic[];
  /** 智能补全：按光标偏移给出命名空间 / Schema 属性 / 函数 / 关键字建议。 */
  complete(source: string, offset: number): CompletionList;
  /** 悬浮提示：函数签名与说明、变量路径类型、命名空间与关键字说明。 */
  hover(source: string, offset: number): HoverInfo | null;
  /** 自动格式化：解析失败时原样返回；成功时输出规范空白与注释保留的源码。 */
  format(source: string): FormatResult;
  /** 变量面板：Schema 展开后的扁平路径列表。 */
  variables(): readonly VariableItem[];
  /** 函数面板：指定 Profile 可用的函数元数据（缺省取编辑器档位）。 */
  functions(profile?: ExpressionProfile): readonly FunctionItem[];
  /** 依赖分析：静态依赖、命名空间、能力标签、推断类型与成本。 */
  analyzeDependencies(source: string): DependencyAnalysis;
  /** 执行预览：编译 → 构造上下文 → 同步求值，返回结果 / 错误 / 轨迹 / 统计。 */
  preview(source: string, input: PreviewInput): PreviewResult;
  /** 调试模式：AST 视图 + 诊断 +（可选）执行轨迹视图。 */
  debug(source: string, input?: PreviewInput): DebugView;
  /** 可视化条件构建器：spec → 源码 → 同一解析链路 → AST 与诊断。 */
  buildCondition(spec: ConditionSpec): ConditionBuildResult;
}

/** 供内部模块复用的编辑器模型（由 createExpressionEditor 装配一次，模块只读）。 */
export interface EditorModel {
  readonly engine: ExpressionEngine;
  readonly profile: ExpressionProfile;
  readonly expectedType?: TypeRef;
  readonly expressionId?: string;
  readonly registry: FunctionRegistrySnapshot;
  readonly namespaces: readonly string[];
  readonly languageVersion: string;
  readonly maxCompletionItems: number;
  schemaOf(namespace: string): TypeRef | undefined;
  functionOf(name: string): FunctionDefinition | undefined;
}
